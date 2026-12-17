/**
 * Performance Max asset-group tools: create an asset group (atomically, with all
 * of its assets) under an existing PMax campaign, and attach more text / image
 * assets to an asset group. New campaigns and listing groups: pmaxCampaign.ts.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { enums, type resources } from "google-ads-api";
import { z } from "zod";
import { getCustomer, formatGoogleAdsError } from "../client.js";
import { ResponseFormat, ok, fail, toJson } from "../format.js";
import {
  assetGroupCreativeShape,
  buildAssetGroupOperations,
  findAssetGroupResult,
  validateCreative,
  type AssetGroupBuildInput,
} from "./pmaxCampaign.js";

function idFromResourceName(rn: string | null | undefined): string {
  return rn?.split("/").pop() ?? "";
}

export function registerPmaxTools(server: McpServer): void {
  // ---- create_asset_group ----------------------------------------------------
  const createInput = z.object({
    campaign_id: z.string().describe("Numeric PERFORMANCE_MAX campaign ID."),
    name: z.string().min(1).max(255),
    final_url: z.string().url().describe("Landing page URL for the asset group."),
    status: z.enum(["ENABLED", "PAUSED"]).default("PAUSED"),
    ...assetGroupCreativeShape,
    validate_only: z.boolean().default(false).describe("true = dry run: Google validates, nothing is created."),
    customer_id: z.string().optional(),
    response_format: z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN),
  });

  server.registerTool(
    "google_ads_create_asset_group",
    {
      title: "Create Performance Max Asset Group",
      description: `Create an asset group with all of its assets under an existing Performance Max campaign, in ONE atomic request (Google rejects an asset group created without its required assets).

Asset minimums: ≥3 headlines (≤30), ≥1 long headline (≤90), ≥2 descriptions (≤90, one ≤60), ≥1 MARKETING_IMAGE, ≥1 SQUARE_MARKETING_IMAGE. Brand assets: if the campaign has brand guidelines on, business name + logos live on the campaign and are only added when the campaign lacks them; otherwise business_name + ≥1 LOGO are required here. Retail campaigns (Merchant Center linked) may get a feed-only asset group; an "all products" listing group is added (refine with google_ads_set_pmax_listing_groups).

To create a brand-new PMax campaign use google_ads_create_pmax_campaign.

Args:
  - campaign_id, name, final_url, status ('PAUSED' default)
  - headlines / long_headlines / descriptions, images ([{ field_type, url | asset_resource_name }]), youtube_video_ids?, business_name?, call_to_action?, path1?, path2?
  - validate_only (boolean), customer_id?, response_format

Returns (json): { "resource_name": string, "asset_group_id": string, "assets_created": number, "customer_id": string }`,
      inputSchema: createInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const customer = getCustomer(args.customer_id);
        const customerId = customer.credentials.customer_id;
        const campaignId = args.campaign_id.replace(/\D/g, "");
        if (!campaignId) return fail(`Invalid campaign_id "${args.campaign_id}".`);
        const campaign = `customers/${customerId}/campaigns/${campaignId}`;

        const rows = await customer.query(
          `SELECT campaign.advertising_channel_type, campaign.brand_guidelines_enabled, campaign.shopping_setting.merchant_id ` +
            `FROM campaign WHERE campaign.resource_name = '${campaign}' LIMIT 1`,
        );
        const row = rows[0]?.campaign;
        if (!row) return fail(`Campaign ${campaignId} not found.`);
        const channel = String(row.advertising_channel_type);
        if (channel !== "PERFORMANCE_MAX" && channel !== String(enums.AdvertisingChannelType.PERFORMANCE_MAX)) {
          return fail(`Campaign ${campaignId} is not a Performance Max campaign (channel ${channel}).`);
        }
        const brandAtCampaign = Boolean(row.brand_guidelines_enabled);
        const retail = Boolean(row.shopping_setting?.merchant_id);

        // With brand guidelines on, add campaign-level brand links only if the campaign lacks them.
        let needName = false;
        let needLogo = false;
        if (brandAtCampaign) {
          const brandRows = await customer.query(
            `SELECT campaign_asset.field_type FROM campaign_asset WHERE campaign.resource_name = '${campaign}' ` +
              `AND campaign_asset.field_type IN ('BUSINESS_NAME', 'LOGO') AND campaign_asset.status != 'REMOVED'`,
          );
          const fields = new Set(brandRows.map((r) => String(r.campaign_asset?.field_type)));
          const hasName = fields.has("BUSINESS_NAME") || fields.has(String(enums.AssetFieldType.BUSINESS_NAME));
          const hasLogo = fields.has("LOGO") || fields.has(String(enums.AssetFieldType.LOGO));
          needName = !hasName;
          needLogo = !hasLogo;
        }

        const input: AssetGroupBuildInput = {
          customerId,
          campaign,
          assetGroupTempId: -1,
          name: args.name,
          final_url: args.final_url,
          status: args.status,
          headlines: args.headlines,
          long_headlines: args.long_headlines,
          descriptions: args.descriptions,
          images: args.images,
          youtube_video_ids: args.youtube_video_ids,
          business_name: args.business_name,
          call_to_action: args.call_to_action,
          path1: args.path1,
          path2: args.path2,
          brandAtCampaignLevel: brandAtCampaign,
          createCampaignBusinessName: needName,
          createCampaignLogo: needLogo,
          retail,
          nameSuffix: Date.now().toString(36),
        };
        const invalid = validateCreative(
          input,
          brandAtCampaign ? { businessName: needName, logo: needLogo } : { businessName: true, logo: true },
        );
        if (invalid) return fail(invalid);

        const built = await buildAssetGroupOperations(input, -10);
        const resp = await customer.mutateResources(built.ops, { validate_only: args.validate_only });
        const resourceName = findAssetGroupResult(resp);
        const output = {
          resource_name: resourceName,
          asset_group_id: idFromResourceName(resourceName),
          assets_created: built.assetCount,
          skipped_brand_inputs: built.skippedBrand,
          retail,
          validate_only: args.validate_only,
          customer_id: customerId,
        };
        if (args.validate_only) {
          return ok(
            args.response_format === ResponseFormat.JSON
              ? toJson(output)
              : `✅ Validation passed for asset group **${args.name}** (${built.ops.length} operations). Nothing was created.`,
            output,
          );
        }
        if (!resourceName) return fail("Asset group creation returned no resource name.");
        const text =
          args.response_format === ResponseFormat.JSON
            ? toJson(output)
            : `✅ Created asset group **${args.name}** (${output.asset_group_id}) under campaign ${campaignId} with ${built.assetCount} new asset(s)${retail ? ", all products included" : ""}.\n- Resource: \`${resourceName}\`` +
              (built.skippedBrand.length
                ? `\n- ⚠️ Not linked (the campaign already has these brand assets; brand guidelines keep them at campaign level): ${built.skippedBrand.join(", ")}`
                : "");
        return ok(text, output);
      } catch (error) {
        return fail(formatGoogleAdsError(error));
      }
    },
  );

  // ---- add_asset_group_assets ------------------------------------------------
  const addInput = z.object({
    asset_group_id: z.string().describe("Numeric asset group ID."),
    headlines: z.array(z.string().min(1).max(30)).max(15).optional().describe("Headlines (≤30 chars)."),
    long_headlines: z.array(z.string().min(1).max(90)).max(5).optional().describe("Long headlines (≤90 chars)."),
    descriptions: z.array(z.string().min(1).max(90)).max(5).optional().describe("Descriptions (≤90 chars)."),
    business_name: z.string().min(1).max(25).optional().describe("Business name (≤25 chars)."),
    image_asset_resource_names: z
      .array(z.object({
        asset_resource_name: z.string().min(1),
        field_type: z.enum(["MARKETING_IMAGE", "SQUARE_MARKETING_IMAGE", "PORTRAIT_MARKETING_IMAGE", "LOGO", "LANDSCAPE_LOGO"]),
      }))
      .max(20)
      .optional()
      .describe("Existing image assets (from add_image_asset) to link, each with its field type."),
    customer_id: z.string().optional(),
    response_format: z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN),
  });

  server.registerTool(
    "google_ads_add_asset_group_assets",
    {
      title: "Add Assets to Performance Max Asset Group",
      description: `Add more text assets (headlines, long headlines, descriptions, business name) and existing image assets to an asset group that ALREADY exists. A new asset group must be created with its required assets in one call: use google_ads_create_asset_group (existing campaign) or google_ads_create_pmax_campaign (new campaign). On brand-guidelines campaigns, business name and logos belong on the campaign (google_ads_add_campaign_assets), not the asset group.

Args:
  - asset_group_id (string)
  - headlines / long_headlines / descriptions (string[], optional) / business_name (string, optional)
  - image_asset_resource_names (array, optional): each { asset_resource_name, field_type }
  - customer_id (string, optional)
  - response_format ('markdown' | 'json')`,
      inputSchema: addInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const customer = getCustomer(args.customer_id);
        const customerId = customer.credentials.customer_id;
        const assetGroup = `customers/${customerId}/assetGroups/${args.asset_group_id.replace(/\D/g, "")}`;

        // 1) Build text assets to create, tracking their PMax field type.
        const pending: Array<{ field: string; asset: resources.IAsset; label: string }> = [];
        for (const t of args.headlines ?? []) pending.push({ field: "HEADLINE", asset: { text_asset: { text: t } }, label: t });
        for (const t of args.long_headlines ?? []) pending.push({ field: "LONG_HEADLINE", asset: { text_asset: { text: t } }, label: t });
        for (const t of args.descriptions ?? []) pending.push({ field: "DESCRIPTION", asset: { text_asset: { text: t } }, label: t });
        if (args.business_name) pending.push({ field: "BUSINESS_NAME", asset: { text_asset: { text: args.business_name } }, label: args.business_name });

        const links: resources.IAssetGroupAsset[] = [];

        if (pending.length) {
          const resp = await customer.assets.create(pending.map((p) => p.asset));
          const created = (resp.results ?? []).map((r) => r.resource_name ?? "");
          if (created.length !== pending.length) return fail("Text asset creation count mismatch; aborting before linking.");
          pending.forEach((p, i) => links.push({ asset_group: assetGroup, asset: created[i], field_type: p.field as never }));
        }

        // 2) Link any pre-created image assets.
        for (const img of args.image_asset_resource_names ?? []) {
          links.push({ asset_group: assetGroup, asset: img.asset_resource_name, field_type: img.field_type });
        }

        if (links.length === 0) return fail("Provide at least one text asset or image to link.");
        await customer.assetGroupAssets.create(links);

        const output = { asset_group_id: args.asset_group_id.replace(/\D/g, ""), linked: links.length, customer_id: customerId };
        const text =
          args.response_format === ResponseFormat.JSON
            ? toJson(output)
            : `✅ Linked ${links.length} asset(s) to asset group ${output.asset_group_id}.`;
        return ok(text, output);
      } catch (error) {
        return fail(formatGoogleAdsError(error));
      }
    },
  );
}
