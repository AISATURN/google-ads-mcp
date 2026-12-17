/**
 * Performance Max end-to-end: create a PMax campaign atomically (budget +
 * campaign + targeting + brand assets + asset group + creative assets [+
 * Merchant Center link and listing group for retail]) in ONE mutate request,
 * and manage the listing-group tree of a retail asset group.
 *
 * The Google Ads API rejects a PMax campaign / asset group that is created
 * without its mandatory assets, so these pieces cannot be built call by call.
 * buildAssetGroupOperations() is shared with google_ads_create_asset_group.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MutateOperation, resources } from "google-ads-api";
import { z } from "zod";
import { getCustomer, toMicros, formatGoogleAdsError } from "../client.js";
import { ResponseFormat, ok, fail, toJson } from "../format.js";
import { fetchPublicImage } from "../imageFetch.js";

function idFromResourceName(rn: string | null | undefined): string {
  return rn?.split("/").pop() ?? "";
}

const DATE_OR_DATETIME_RE = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/;
function toCampaignDateTime(value: string, kind: "start" | "end"): string {
  return /\d{2}:\d{2}:\d{2}$/.test(value) ? value : `${value} ${kind === "start" ? "00:00:00" : "23:59:59"}`;
}

// ---- shared asset-group schema & builder -------------------------------------

export const ASSET_GROUP_IMAGE_FIELDS = [
  "MARKETING_IMAGE",
  "SQUARE_MARKETING_IMAGE",
  "PORTRAIT_MARKETING_IMAGE",
] as const;
export const BRAND_IMAGE_FIELDS = ["LOGO", "LANDSCAPE_LOGO"] as const;

export const CALL_TO_ACTIONS = [
  "LEARN_MORE", "GET_QUOTE", "APPLY_NOW", "SIGN_UP", "CONTACT_US", "SUBSCRIBE", "DOWNLOAD", "BOOK_NOW",
  "SHOP_NOW", "BUY_NOW", "DONATE_NOW", "ORDER_NOW", "PLAY_NOW", "SEE_MORE", "START_NOW", "VISIT_SITE", "WATCH_NOW",
] as const;

const imageRef = z.object({
  field_type: z.enum([...ASSET_GROUP_IMAGE_FIELDS, ...BRAND_IMAGE_FIELDS]),
  url: z.string().url().optional().describe("Public image URL to upload (PNG/JPG, ≤5 MB)."),
  asset_resource_name: z.string().optional().describe("Existing image asset (customers/X/assets/Y) instead of url."),
});
export type ImageRef = z.infer<typeof imageRef>;

/** Creative fields shared by create_pmax_campaign and create_asset_group. */
export const assetGroupCreativeShape = {
  headlines: z.array(z.string().min(1).max(30)).max(15).optional().describe("3-15 headlines, ≤30 chars."),
  long_headlines: z.array(z.string().min(1).max(90)).max(5).optional().describe("1-5 long headlines, ≤90 chars."),
  descriptions: z
    .array(z.string().min(1).max(90))
    .max(5)
    .optional()
    .describe("2-5 descriptions, ≤90 chars; at least one must be ≤60 chars."),
  images: z
    .array(imageRef)
    .max(30)
    .optional()
    .describe(
      "Images, each { field_type, url | asset_resource_name }. Needs ≥1 MARKETING_IMAGE (1.91:1, ≥600×314) and ≥1 SQUARE_MARKETING_IMAGE (1:1, ≥300×300); " +
        "PORTRAIT_MARKETING_IMAGE (4:5) optional. LOGO (1:1, ≥128×128) / LANDSCAPE_LOGO (4:1) are brand assets.",
    ),
  youtube_video_ids: z.array(z.string().min(5).max(20)).max(5).optional().describe("YouTube video IDs (optional)."),
  business_name: z.string().min(1).max(25).optional().describe("Business name (≤25 chars) — a brand asset."),
  call_to_action: z.enum(CALL_TO_ACTIONS).optional().describe("Call to action (optional; default is automated)."),
  path1: z.string().max(15).optional().describe("Display URL path 1 (optional)."),
  path2: z.string().max(15).optional().describe("Display URL path 2 (optional, needs path1)."),
};

export interface AssetGroupBuildInput {
  customerId: string;
  campaign: string; // resource name (may be a temp one)
  assetGroupTempId: number;
  name: string;
  final_url: string;
  status: "ENABLED" | "PAUSED";
  headlines?: string[];
  long_headlines?: string[];
  descriptions?: string[];
  images?: ImageRef[];
  youtube_video_ids?: string[];
  business_name?: string;
  call_to_action?: (typeof CALL_TO_ACTIONS)[number];
  path1?: string;
  path2?: string;
  /** Brand guidelines on: business name + logos are linked to the campaign, not the asset group. */
  brandAtCampaignLevel: boolean;
  /** Brand guidelines on: which campaign-level brand links are missing and must be created here. */
  createCampaignBusinessName: boolean;
  createCampaignLogo: boolean;
  /** Retail (Merchant Center linked): feed-only asset group allowed, root listing group created. */
  retail: boolean;
  nameSuffix: string;
}

/** Counts the image refs of a field type. */
function countImages(images: ImageRef[] | undefined, field: string): number {
  return (images ?? []).filter((i) => i.field_type === field).length;
}

/**
 * Checks the PMax minimums. Returns an error string or null. A retail asset
 * group may be feed-only (no creative at all); once any creative is given the
 * full set is required.
 */
export function validateCreative(
  input: AssetGroupBuildInput,
  need: { businessName: boolean; logo: boolean },
): string | null {
  for (const img of input.images ?? []) {
    if (!img.url === !img.asset_resource_name) {
      return `Each image needs exactly one of 'url' or 'asset_resource_name' (field ${img.field_type}).`;
    }
  }
  if (input.path2 && !input.path1) return "'path2' needs 'path1'.";

  const errors: string[] = [];
  if (need.businessName && !input.business_name) errors.push("business_name is required");
  if (need.logo && countImages(input.images, "LOGO") < 1) errors.push("at least 1 LOGO image is required");

  const creativeGiven =
    (input.headlines?.length ?? 0) +
      (input.long_headlines?.length ?? 0) +
      (input.descriptions?.length ?? 0) +
      ASSET_GROUP_IMAGE_FIELDS.reduce((n, f) => n + countImages(input.images, f), 0) +
      (input.youtube_video_ids?.length ?? 0) >
    0;

  if (!input.retail || creativeGiven) {
    if ((input.headlines?.length ?? 0) < 3) errors.push("≥3 headlines");
    if ((input.long_headlines?.length ?? 0) < 1) errors.push("≥1 long headline");
    if ((input.descriptions?.length ?? 0) < 2) errors.push("≥2 descriptions");
    else if (!(input.descriptions ?? []).some((d) => d.length <= 60)) errors.push("one description ≤60 chars");
    if (countImages(input.images, "MARKETING_IMAGE") < 1) errors.push("≥1 MARKETING_IMAGE");
    if (countImages(input.images, "SQUARE_MARKETING_IMAGE") < 1) errors.push("≥1 SQUARE_MARKETING_IMAGE");
  }
  if (countImages(input.images, "MARKETING_IMAGE") > 20 || countImages(input.images, "SQUARE_MARKETING_IMAGE") > 20) {
    errors.push("at most 20 images per image type");
  }
  if (countImages(input.images, "LOGO") + countImages(input.images, "LANDSCAPE_LOGO") > 5) errors.push("at most 5 logos");

  if (errors.length === 0) return null;
  const hint = input.retail ? " (a retail asset group may also be feed-only: omit all headlines/descriptions/images except logos)" : "";
  return `Performance Max asset minimums not met: ${errors.join(", ")}${hint}.`;
}

/**
 * Builds the mutate operations for one asset group and its assets. Temp asset
 * IDs start at `firstAssetTempId` and count down. Image URLs are downloaded.
 */
export async function buildAssetGroupOperations(
  input: AssetGroupBuildInput,
  firstAssetTempId: number,
): Promise<{ ops: MutateOperation<unknown>[]; assetCount: number; skippedBrand: string[] }> {
  const { customerId } = input;
  let nextId = firstAssetTempId;
  const newAsset = () => `customers/${customerId}/assets/${nextId--}`;
  const assetGroup = `customers/${customerId}/assetGroups/${input.assetGroupTempId}`;

  const assetOps: MutateOperation<unknown>[] = [];
  const groupLinks: Array<{ asset: string; field: string }> = [];
  const campaignLinks: Array<{ asset: string; field: string }> = [];

  const addText = (text: string, field: string, target: "group" | "campaign") => {
    const rn = newAsset();
    assetOps.push({ entity: "asset", operation: "create", resource: { resource_name: rn, text_asset: { text } } as resources.IAsset });
    (target === "group" ? groupLinks : campaignLinks).push({ asset: rn, field });
  };

  for (const t of input.headlines ?? []) addText(t, "HEADLINE", "group");
  for (const t of input.long_headlines ?? []) addText(t, "LONG_HEADLINE", "group");
  for (const t of input.descriptions ?? []) addText(t, "DESCRIPTION", "group");

  const brandTarget: "group" | "campaign" = input.brandAtCampaignLevel ? "campaign" : "group";
  const includeName = !input.brandAtCampaignLevel || input.createCampaignBusinessName;
  const includeLogos = !input.brandAtCampaignLevel || input.createCampaignLogo;
  const skippedBrand: string[] = [];
  if (input.business_name) {
    if (includeName) addText(input.business_name, "BUSINESS_NAME", brandTarget);
    else skippedBrand.push("business_name");
  }

  // Images: download in parallel, then create.
  const images = input.images ?? [];
  const bytes = await Promise.all(images.map((img) => (img.url ? fetchPublicImage(img.url) : Promise.resolve(null))));
  images.forEach((img, i) => {
    const isBrand = (BRAND_IMAGE_FIELDS as readonly string[]).includes(img.field_type);
    if (isBrand && !includeLogos) {
      skippedBrand.push(`${img.field_type} image ${i + 1}`);
      return;
    }
    const target = isBrand ? brandTarget : "group";
    let rn = img.asset_resource_name ?? "";
    if (!rn) {
      rn = newAsset();
      assetOps.push({
        entity: "asset",
        operation: "create",
        resource: {
          resource_name: rn,
          name: `${input.name} ${img.field_type.toLowerCase()} ${i + 1} ${input.nameSuffix}`.slice(0, 255),
          type: "IMAGE",
          image_asset: { data: bytes[i] as unknown as Uint8Array },
        } as resources.IAsset,
      });
    }
    (target === "group" ? groupLinks : campaignLinks).push({ asset: rn, field: img.field_type });
  });

  for (const id of input.youtube_video_ids ?? []) {
    const rn = newAsset();
    assetOps.push({
      entity: "asset",
      operation: "create",
      resource: { resource_name: rn, youtube_video_asset: { youtube_video_id: id } } as resources.IAsset,
    });
    groupLinks.push({ asset: rn, field: "YOUTUBE_VIDEO" });
  }

  if (input.call_to_action) {
    const rn = newAsset();
    assetOps.push({
      entity: "asset",
      operation: "create",
      resource: { resource_name: rn, call_to_action_asset: { call_to_action: input.call_to_action } } as resources.IAsset,
    });
    groupLinks.push({ asset: rn, field: "CALL_TO_ACTION_SELECTION" });
  }

  const ops: MutateOperation<unknown>[] = [...assetOps];

  for (const l of campaignLinks) {
    ops.push({
      entity: "campaign_asset",
      operation: "create",
      resource: { campaign: input.campaign, asset: l.asset, field_type: l.field } as resources.ICampaignAsset,
    });
  }

  const group: resources.IAssetGroup = {
    resource_name: assetGroup,
    campaign: input.campaign,
    name: input.name,
    final_urls: [input.final_url],
    status: input.status,
  };
  if (input.path1) group.path1 = input.path1;
  if (input.path2) group.path2 = input.path2;
  ops.push({ entity: "asset_group", operation: "create", resource: group });

  for (const l of groupLinks) {
    ops.push({
      entity: "asset_group_asset",
      operation: "create",
      resource: { asset_group: assetGroup, asset: l.asset, field_type: l.field } as resources.IAssetGroupAsset,
    });
  }

  if (input.retail) {
    ops.push({
      entity: "asset_group_listing_group_filter",
      operation: "create",
      resource: {
        asset_group: assetGroup,
        type: "UNIT_INCLUDED",
        listing_source: "SHOPPING",
      } as resources.IAssetGroupListingGroupFilter,
    });
  }

  return { ops, assetCount: assetOps.length, skippedBrand };
}

/** Returns the asset_group resource name from a mutateResources response. */
export function findAssetGroupResult(resp: { mutate_operation_responses?: unknown[] | null }): string {
  for (const r of (resp.mutate_operation_responses ?? []) as Array<Record<string, { resource_name?: string } | undefined>>) {
    const rn = r.asset_group_result?.resource_name;
    if (rn) return rn;
  }
  return "";
}

// ---- tools --------------------------------------------------------------------

export function registerPmaxCampaignTools(server: McpServer): void {
  const createInput = z.object({
    name: z.string().min(1).max(255).describe("Campaign name (unique in the account)."),
    daily_budget: z.number().positive().describe("Daily budget in account currency."),
    final_url: z.string().url().describe("Landing page of the first asset group."),
    asset_group_name: z.string().min(1).max(255).optional().describe("Asset group name (default: '<campaign> — AG1')."),
    ...assetGroupCreativeShape,
    bidding_strategy: z
      .enum(["MAXIMIZE_CONVERSIONS", "MAXIMIZE_CONVERSION_VALUE"])
      .default("MAXIMIZE_CONVERSIONS")
      .describe("PMax bidding: MAXIMIZE_CONVERSIONS (optional target_cpa) or MAXIMIZE_CONVERSION_VALUE (optional target_roas)."),
    target_cpa: z.number().positive().optional().describe("Target CPA (account currency) — with MAXIMIZE_CONVERSIONS."),
    target_roas: z.number().positive().optional().describe("Target ROAS (4.0 = 400%) — with MAXIMIZE_CONVERSION_VALUE."),
    merchant_id: z
      .string()
      .optional()
      .describe("Merchant Center ID for a retail (Shopping feed) PMax. The account must already be linked to it."),
    feed_label: z.string().max(100).optional().describe("Retail only: Merchant Center feed label (e.g. 'TR'). Default: all feeds."),
    geo_target_ids: z
      .array(z.string())
      .max(100)
      .optional()
      .describe("Geo target constant IDs to target (e.g. '2792' = Turkey; see google_ads_search_geo_targets). Default: all locations."),
    language_ids: z
      .array(z.string())
      .max(50)
      .optional()
      .describe("Language constant IDs (e.g. '1037' = Turkish, '1000' = English; see google_ads_search_language_codes). Default: all."),
    final_url_expansion: z
      .boolean()
      .optional()
      .describe(
        "Final URL expansion: let Google send traffic to other relevant pages of the site and build text for them " +
          "(v23 asset automation FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION). false keeps traffic on the asset groups' final URLs. Default: Google's default.",
      ),
    text_asset_automation: z
      .boolean()
      .optional()
      .describe(
        "Allow Google to generate extra text assets from the landing page. Cannot be false while final_url_expansion is true. Default: Google's default.",
      ),
    status: z.enum(["ENABLED", "PAUSED"]).default("PAUSED").describe("Campaign status (default PAUSED). The asset group is always ENABLED."),
    start_date: z.string().regex(DATE_OR_DATETIME_RE).optional().describe("YYYY-MM-DD (optional)."),
    end_date: z.string().regex(DATE_OR_DATETIME_RE).optional().describe("YYYY-MM-DD (optional)."),
    contains_eu_political_advertising: z.boolean().default(false),
    validate_only: z
      .boolean()
      .default(false)
      .describe("true = let Google validate the whole request without creating anything (dry run)."),
    customer_id: z.string().optional(),
    response_format: z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN),
  });

  server.registerTool(
    "google_ads_create_pmax_campaign",
    {
      title: "Create Performance Max Campaign (end-to-end)",
      description: `Create a complete Performance Max campaign in ONE atomic request: budget, campaign, optional geo/language targeting, brand assets (business name + logos at campaign level — brand guidelines on), the first asset group with all its text/image/video assets, and — for retail — the Merchant Center link and an "all products" listing group. If anything is invalid nothing is created.

Asset minimums (non-retail): ≥3 headlines (≤30), ≥1 long headline (≤90), ≥2 descriptions (≤90, one ≤60), ≥1 MARKETING_IMAGE, ≥1 SQUARE_MARKETING_IMAGE, business_name, ≥1 LOGO. With merchant_id the asset group may be feed-only (only business_name + LOGO needed).

Use validate_only=true for a dry run first. Created PAUSED by default.

Args:
  - name, daily_budget, final_url, asset_group_name?
  - headlines / long_headlines / descriptions (string[]), images ([{ field_type, url | asset_resource_name }]), youtube_video_ids?, business_name, call_to_action?, path1?, path2?
  - bidding_strategy (MAXIMIZE_CONVERSIONS default | MAXIMIZE_CONVERSION_VALUE), target_cpa?, target_roas?
  - merchant_id?, feed_label? (retail)
  - geo_target_ids?, language_ids?
  - final_url_expansion?, text_asset_automation?
  - status ('PAUSED' default), start_date?, end_date?, contains_eu_political_advertising
  - validate_only (boolean), customer_id?, response_format

Returns (json): { "campaign_id", "campaign_resource_name", "asset_group_id", "budget_resource_name", "assets_created", "validate_only", "customer_id" }

Next steps: more asset groups with google_ads_create_asset_group, product filters with google_ads_set_pmax_listing_groups (retail), brand exclusions with google_ads_add_pmax_brand_exclusion, audience signals with google_ads_attach_audience, then google_ads_update_campaign_status ENABLED.`,
      inputSchema: createInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        if (typeof args.target_cpa === "number" && args.bidding_strategy !== "MAXIMIZE_CONVERSIONS") {
          return fail("'target_cpa' needs bidding_strategy MAXIMIZE_CONVERSIONS.");
        }
        if (typeof args.target_roas === "number" && args.bidding_strategy !== "MAXIMIZE_CONVERSION_VALUE") {
          return fail("'target_roas' needs bidding_strategy MAXIMIZE_CONVERSION_VALUE.");
        }
        if (args.feed_label && !args.merchant_id) return fail("'feed_label' needs 'merchant_id'.");
        const merchantId = args.merchant_id ? args.merchant_id.replace(/\D/g, "") : "";
        if (args.merchant_id && !merchantId) return fail(`Invalid merchant_id "${args.merchant_id}".`);

        const customer = getCustomer(args.customer_id);
        const customerId = customer.credentials.customer_id;
        const suffix = Date.now().toString(36);
        const budget = `customers/${customerId}/campaignBudgets/-1`;
        const campaign = `customers/${customerId}/campaigns/-2`;

        const groupInput: AssetGroupBuildInput = {
          customerId,
          campaign,
          assetGroupTempId: -3,
          name: args.asset_group_name ?? `${args.name} — AG1`,
          final_url: args.final_url,
          status: "ENABLED",
          headlines: args.headlines,
          long_headlines: args.long_headlines,
          descriptions: args.descriptions,
          images: args.images,
          youtube_video_ids: args.youtube_video_ids,
          business_name: args.business_name,
          call_to_action: args.call_to_action,
          path1: args.path1,
          path2: args.path2,
          brandAtCampaignLevel: true,
          createCampaignBusinessName: true,
          createCampaignLogo: true,
          retail: Boolean(merchantId),
          nameSuffix: suffix,
        };
        const invalid = validateCreative(groupInput, { businessName: true, logo: true });
        if (invalid) return fail(invalid);

        const camp: resources.ICampaign = {
          resource_name: campaign,
          name: args.name,
          advertising_channel_type: "PERFORMANCE_MAX",
          status: args.status,
          campaign_budget: budget,
          brand_guidelines_enabled: true,
          contains_eu_political_advertising: args.contains_eu_political_advertising
            ? "CONTAINS_EU_POLITICAL_ADVERTISING"
            : "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
        };
        if (args.bidding_strategy === "MAXIMIZE_CONVERSIONS") {
          camp.maximize_conversions = typeof args.target_cpa === "number" ? { target_cpa_micros: toMicros(args.target_cpa) } : {};
        } else {
          camp.maximize_conversion_value = typeof args.target_roas === "number" ? { target_roas: args.target_roas } : {};
        }
        if (merchantId) {
          camp.shopping_setting = { merchant_id: Number(merchantId), ...(args.feed_label ? { feed_label: args.feed_label } : {}) };
        }
        if (args.final_url_expansion === true && args.text_asset_automation === false) {
          return fail(
            "Google does not allow opting out of text_asset_automation while final_url_expansion is on. " +
              "Turn final_url_expansion off too, or leave text_asset_automation unset.",
          );
        }
        const automation: resources.Campaign.IAssetAutomationSetting[] = [];
        if (typeof args.final_url_expansion === "boolean") {
          automation.push({
            asset_automation_type: "FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION",
            asset_automation_status: args.final_url_expansion ? "OPTED_IN" : "OPTED_OUT",
          });
        }
        if (typeof args.text_asset_automation === "boolean") {
          automation.push({
            asset_automation_type: "TEXT_ASSET_AUTOMATION",
            asset_automation_status: args.text_asset_automation ? "OPTED_IN" : "OPTED_OUT",
          });
        }
        if (automation.length) camp.asset_automation_settings = automation;
        if (args.start_date) camp.start_date_time = toCampaignDateTime(args.start_date, "start");
        if (args.end_date) camp.end_date_time = toCampaignDateTime(args.end_date, "end");

        const ops: MutateOperation<unknown>[] = [
          {
            entity: "campaign_budget",
            operation: "create",
            resource: {
              resource_name: budget,
              name: `${args.name} — budget ${suffix}`,
              amount_micros: toMicros(args.daily_budget),
              delivery_method: "STANDARD",
              explicitly_shared: false,
            } as resources.ICampaignBudget,
          },
          { entity: "campaign", operation: "create", resource: camp },
        ];
        for (const raw of args.geo_target_ids ?? []) {
          const id = raw.replace(/\D/g, "");
          if (!id) return fail(`Invalid geo target id "${raw}".`);
          ops.push({
            entity: "campaign_criterion",
            operation: "create",
            resource: { campaign, location: { geo_target_constant: `geoTargetConstants/${id}` } } as resources.ICampaignCriterion,
          });
        }
        for (const raw of args.language_ids ?? []) {
          const id = raw.replace(/\D/g, "");
          if (!id) return fail(`Invalid language id "${raw}".`);
          ops.push({
            entity: "campaign_criterion",
            operation: "create",
            resource: { campaign, language: { language_constant: `languageConstants/${id}` } } as resources.ICampaignCriterion,
          });
        }

        const built = await buildAssetGroupOperations(groupInput, -10);
        ops.push(...built.ops);

        const resp = await customer.mutateResources(ops, { validate_only: args.validate_only });
        const responses = resp.mutate_operation_responses ?? [];
        const campaignRn = responses[1]?.campaign_result?.resource_name ?? "";
        const budgetRn = responses[0]?.campaign_budget_result?.resource_name ?? "";
        const assetGroupRn = findAssetGroupResult(resp);

        const output = {
          campaign_id: idFromResourceName(campaignRn),
          campaign_resource_name: campaignRn,
          asset_group_id: idFromResourceName(assetGroupRn),
          budget_resource_name: budgetRn,
          assets_created: built.assetCount,
          retail: Boolean(merchantId),
          validate_only: args.validate_only,
          customer_id: customerId,
        };
        if (args.validate_only) {
          const text =
            args.response_format === ResponseFormat.JSON
              ? toJson(output)
              : `✅ Validation passed — Google accepted the full PMax request (${ops.length} operations, ${built.assetCount} new assets). Nothing was created; run again with validate_only=false.`;
          return ok(text, output);
        }
        if (!campaignRn) return fail("PMax creation returned no campaign resource name. Verify with google_ads_list_campaigns.");
        const text =
          args.response_format === ResponseFormat.JSON
            ? toJson(output)
            : [
                `✅ Created Performance Max campaign **${args.name}** (${output.campaign_id}) — ${args.status}`,
                `- Asset group: ${output.asset_group_id} (${built.assetCount} new assets)`,
                `- Budget: ${args.daily_budget}/day · Bidding: ${args.bidding_strategy}`,
                merchantId ? `- Retail: Merchant Center ${merchantId}${args.feed_label ? ` (feed ${args.feed_label})` : ""}, all products included` : `- Non-retail`,
                args.status === "PAUSED" ? `- Enable with google_ads_update_campaign_status when ready.` : "",
              ]
                .filter(Boolean)
                .join("\n");
        return ok(text, output);
      } catch (error) {
        return fail(formatGoogleAdsError(error));
      }
    },
  );

  // ---- set_pmax_listing_groups ---------------------------------------------------
  const DIMENSIONS = [
    "BRAND",
    "PRODUCT_TYPE_L1",
    "CUSTOM_LABEL_0",
    "CUSTOM_LABEL_1",
    "CUSTOM_LABEL_2",
    "CUSTOM_LABEL_3",
    "CUSTOM_LABEL_4",
    "ITEM_ID",
  ] as const;

  const listingInput = z.object({
    asset_group_id: z.string().describe("Numeric asset group ID of a retail PMax campaign."),
    mode: z
      .enum(["ALL_PRODUCTS", "SUBDIVIDE"])
      .describe("ALL_PRODUCTS = one node including the whole feed; SUBDIVIDE = split by one dimension."),
    dimension: z.enum(DIMENSIONS).optional().describe("SUBDIVIDE only: the product attribute to split on."),
    values: z
      .array(z.object({ value: z.string().min(1), include: z.boolean().default(true) }))
      .max(500)
      .optional()
      .describe("SUBDIVIDE only: attribute values, each included (default) or excluded."),
    others_included: z
      .boolean()
      .default(false)
      .describe("SUBDIVIDE only: whether products matching none of the values are included (default false = excluded)."),
    customer_id: z.string().optional(),
    response_format: z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN),
  });

  server.registerTool(
    "google_ads_set_pmax_listing_groups",
    {
      title: "Set PMax Listing Groups (product filter)",
      description: `Replace the listing-group (product filter) tree of a retail Performance Max asset group in one atomic request. Only the Merchant Center (SHOPPING) tree is replaced; webpage (URL) filters are left untouched.

  - mode ALL_PRODUCTS: include the whole Merchant Center feed.
  - mode SUBDIVIDE: split by one dimension (BRAND, PRODUCT_TYPE_L1, CUSTOM_LABEL_0-4, ITEM_ID); list values to include or exclude, and choose whether everything else is included.

Example: only two brands → mode SUBDIVIDE, dimension BRAND, values [{value:'deercase'},{value:'vinci'}], others_included false.

Args:
  - asset_group_id (string), mode, dimension?, values?, others_included?
  - customer_id (string, optional), response_format

Returns (json): { "asset_group_id", "removed": number, "created": number, "customer_id" }`,
      inputSchema: listingInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        if (args.mode === "SUBDIVIDE" && (!args.dimension || !args.values?.length)) {
          return fail("SUBDIVIDE needs 'dimension' and at least one entry in 'values'.");
        }
        const groupId = args.asset_group_id.replace(/\D/g, "");
        if (!groupId) return fail(`Invalid asset_group_id "${args.asset_group_id}".`);
        const customer = getCustomer(args.customer_id);
        const customerId = customer.credentials.customer_id;
        const assetGroup = `customers/${customerId}/assetGroups/${groupId}`;

        const rows = await customer.query(
          `SELECT asset_group_listing_group_filter.resource_name, asset_group_listing_group_filter.parent_listing_group_filter ` +
            `FROM asset_group_listing_group_filter WHERE asset_group.resource_name = '${assetGroup}' ` +
            `AND asset_group_listing_group_filter.listing_source = 'SHOPPING'`,
        );
        const existing = rows
          .map((r) => r.asset_group_listing_group_filter)
          .filter((f): f is NonNullable<typeof f> => Boolean(f?.resource_name));

        // Remove deepest nodes first: order by depth computed from parent links.
        const parentOf = new Map(existing.map((f) => [f.resource_name as string, f.parent_listing_group_filter ?? ""]));
        const depth = (rn: string): number => {
          let d = 0;
          let cur = parentOf.get(rn) ?? "";
          while (cur && d < 20) {
            d++;
            cur = parentOf.get(cur) ?? "";
          }
          return d;
        };
        const removals = [...parentOf.keys()].sort((a, b) => depth(b) - depth(a));

        const ops: MutateOperation<unknown>[] = removals.map((rn) => ({
          entity: "asset_group_listing_group_filter",
          operation: "remove",
          resource: { resource_name: rn } as resources.IAssetGroupListingGroupFilter,
        }));

        let created = 0;
        if (args.mode === "ALL_PRODUCTS") {
          ops.push({
            entity: "asset_group_listing_group_filter",
            operation: "create",
            resource: { asset_group: assetGroup, type: "UNIT_INCLUDED", listing_source: "SHOPPING" } as resources.IAssetGroupListingGroupFilter,
          });
          created = 1;
        } else {
          const root = `customers/${customerId}/assetGroupListingGroupFilters/${groupId}~-1`;
          ops.push({
            entity: "asset_group_listing_group_filter",
            operation: "create",
            resource: { resource_name: root, asset_group: assetGroup, type: "SUBDIVISION", listing_source: "SHOPPING" } as resources.IAssetGroupListingGroupFilter,
          });
          const dim = args.dimension as (typeof DIMENSIONS)[number];
          const caseValue = (value?: string): resources.IListingGroupFilterDimension => {
            const v = value === undefined ? {} : { value };
            if (dim === "BRAND") return { product_brand: v };
            if (dim === "PRODUCT_TYPE_L1") return { product_type: { ...v, level: "LEVEL1" } };
            if (dim === "ITEM_ID") return { product_item_id: v };
            return { product_custom_attribute: { ...v, index: `INDEX${dim.slice(-1)}` as "INDEX0" } };
          };
          for (const entry of args.values ?? []) {
            ops.push({
              entity: "asset_group_listing_group_filter",
              operation: "create",
              resource: {
                asset_group: assetGroup,
                parent_listing_group_filter: root,
                type: entry.include ? "UNIT_INCLUDED" : "UNIT_EXCLUDED",
                listing_source: "SHOPPING",
                case_value: caseValue(entry.value),
              } as resources.IAssetGroupListingGroupFilter,
            });
          }
          // "Everything else" node: same dimension with no value.
          ops.push({
            entity: "asset_group_listing_group_filter",
            operation: "create",
            resource: {
              asset_group: assetGroup,
              parent_listing_group_filter: root,
              type: args.others_included ? "UNIT_INCLUDED" : "UNIT_EXCLUDED",
              listing_source: "SHOPPING",
              case_value: caseValue(),
            } as resources.IAssetGroupListingGroupFilter,
          });
          created = 2 + (args.values?.length ?? 0);
        }

        await customer.mutateResources(ops);
        const output = { asset_group_id: groupId, removed: removals.length, created, customer_id: customerId };
        const text =
          args.response_format === ResponseFormat.JSON
            ? toJson(output)
            : args.mode === "ALL_PRODUCTS"
              ? `✅ Asset group ${groupId} now includes all products (${removals.length} old node(s) removed).`
              : [
                  `✅ Asset group ${groupId} listing groups split by ${args.dimension} (${removals.length} old node(s) removed):`,
                  ...(args.values ?? []).map((v) => `- ${v.include ? "✅ include" : "🚫 exclude"} \`${v.value}\``),
                  `- ${args.others_included ? "✅ include" : "🚫 exclude"} everything else`,
                ].join("\n");
        return ok(text, output);
      } catch (error) {
        return fail(formatGoogleAdsError(error));
      }
    },
  );
}
