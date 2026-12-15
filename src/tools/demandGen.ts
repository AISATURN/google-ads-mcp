/**
 * Demand Gen tools: create a Demand Gen ad group (with channel controls) and the
 * three Demand Gen ad formats — multi-asset (image), video responsive and
 * carousel. The campaign itself is created with google_ads_create_campaign
 * (channel_type DEMAND_GEN).
 *
 * Each ad tool creates every asset it needs (images from URLs, YouTube videos,
 * carousel cards, call-to-action) and the ad itself in ONE mutate request,
 * linked by temporary asset resource names. If anything fails, nothing is
 * created — no orphaned assets left behind.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MutateOperation, resources, common } from "google-ads-api";
import { z } from "zod";
import { getCustomer, formatGoogleAdsError } from "../client.js";
import { ResponseFormat, ok, fail, toJson } from "../format.js";
import { fetchPublicImage } from "../imageFetch.js";

function idFromResourceName(rn: string | null | undefined): string {
  return rn?.split("/").pop() ?? "";
}

function digits(id: string): string {
  return id.replace(/\D/g, "");
}

const CALL_TO_ACTION_TYPES = [
  "LEARN_MORE",
  "GET_QUOTE",
  "APPLY_NOW",
  "SIGN_UP",
  "CONTACT_US",
  "SUBSCRIBE",
  "DOWNLOAD",
  "BOOK_NOW",
  "SHOP_NOW",
  "BUY_NOW",
  "DONATE_NOW",
  "ORDER_NOW",
  "PLAY_NOW",
  "SEE_MORE",
  "START_NOW",
  "VISIT_SITE",
  "WATCH_NOW",
] as const;

const SELECTABLE_CHANNELS = [
  "YOUTUBE_IN_STREAM",
  "YOUTUBE_IN_FEED",
  "YOUTUBE_SHORTS",
  "DISCOVER",
  "GMAIL",
  "DISPLAY",
] as const;

const ASSET_RN_RE = /^customers\/\d+\/assets\/\d+$/;
const HTTP_URL_RE = /^https?:\/\//i;

/** An image given either as an existing asset resource name or as a public http(s) URL to upload. */
const imageRef = z
  .string()
  .trim()
  .refine((v) => ASSET_RN_RE.test(v) || HTTP_URL_RE.test(v), {
    message: "Must be an image asset resource name (customers/<id>/assets/<id>) or an http(s) image URL.",
  })
  .describe("Existing image asset resource name (customers/.../assets/...) OR a public image URL to upload.");

/**
 * Extracts the 11-character YouTube video ID from a bare ID or a YouTube URL
 * (watch?v=, youtu.be/, shorts/, embed/, live/). Returns null if none is found.
 */
export function youtubeVideoId(value: string): string | null {
  const v = value.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(v)) return v;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www\.|m\.|music\.)/, "");
  let candidate: string | null = null;
  if (host === "youtu.be") candidate = url.pathname.split("/")[1] ?? null;
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    candidate = url.searchParams.get("v") ?? url.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/)?.[1] ?? null;
  }
  return candidate && /^[A-Za-z0-9_-]{11}$/.test(candidate) ? candidate : null;
}

const VIDEO_ONLY_CHANNELS = new Set(["YOUTUBE_IN_STREAM", "YOUTUBE_SHORTS"]);

/**
 * Collects the assets and the ad of one Demand Gen ad into a single atomic
 * mutate. Assets get temporary negative IDs; the ad references those.
 */
class AtomicAdBuilder {
  private nextTempId = -1;
  readonly assetOps: MutateOperation<resources.IAsset>[] = [];
  private readonly stamp = Date.now().toString(36);
  private imageCount = 0;
  /** URL → temporary asset resource name, so a URL used several times is uploaded once. */
  private readonly uploaded = new Map<string, string>();

  constructor(private readonly customerId: string, private readonly label: string) {}

  /** Queues an asset for creation and returns its temporary resource name. */
  addAsset(asset: resources.IAsset): string {
    const rn = `customers/${this.customerId}/assets/${this.nextTempId--}`;
    this.assetOps.push({ entity: "asset", operation: "create", resource: { ...asset, resource_name: rn } });
    return rn;
  }

  /** Returns an asset resource name for an image ref, downloading and queueing each distinct URL once. */
  async image(ref: string): Promise<string> {
    const value = ref.trim();
    if (ASSET_RN_RE.test(value)) return value;
    if (!HTTP_URL_RE.test(value)) {
      throw new Error(`Invalid image reference '${ref}': use an asset resource name or an http(s) URL.`);
    }
    const cached = this.uploaded.get(value);
    if (cached) return cached;
    const bytes = await fetchPublicImage(value);
    this.imageCount += 1;
    const rn = this.addAsset({
      name: `${this.label} — image ${this.imageCount} ${this.stamp}`.slice(0, 255),
      type: "IMAGE",
      image_asset: { data: bytes as unknown as Uint8Array },
    });
    this.uploaded.set(value, rn);
    return rn;
  }

  async images(refs: string[] | undefined): Promise<common.IAdImageAsset[]> {
    const out: common.IAdImageAsset[] = [];
    for (const ref of refs ?? []) out.push({ asset: await this.image(ref) });
    return out;
  }

  /** Runs all queued asset creations plus the ad in one transaction; returns the ad_group_ad resource name. */
  async commit(
    customer: ReturnType<typeof getCustomer>,
    adGroupAd: resources.IAdGroupAd,
  ): Promise<string> {
    const operations: MutateOperation<resources.IAsset | resources.IAdGroupAd>[] = [
      ...this.assetOps,
      { entity: "ad_group_ad", operation: "create", resource: adGroupAd },
    ];
    const response = await customer.mutateResources(operations);
    const results = response.mutate_operation_responses ?? [];
    return results[results.length - 1]?.ad_group_ad_result?.resource_name ?? "";
  }
}

const commonAdFields = {
  ad_group_id: z.string().describe("Numeric Demand Gen ad group ID."),
  final_url: z.string().url().describe("Landing page URL."),
  ad_name: z.string().min(1).max(255).optional().describe("Optional internal ad name."),
  status: z.enum(["ENABLED", "PAUSED"]).default("PAUSED").describe("Initial ad status (default: PAUSED)."),
  customer_id: z.string().optional().describe("10-digit account ID. Defaults to GOOGLE_ADS_CUSTOMER_ID."),
  response_format: z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN),
};

function adGroupAdOutput(resourceName: string, adGroupId: string, customerId: string, assetsCreated: number) {
  return {
    resource_name: resourceName,
    ad_id: idFromResourceName(resourceName),
    ad_group_id: adGroupId,
    assets_created: assetsCreated,
    customer_id: customerId,
  };
}

export function registerDemandGenTools(server: McpServer): void {
  // ---- create_demand_gen_ad_group --------------------------------------------
  const adGroupInput = z.object({
    campaign_id: z.string().describe("Numeric DEMAND_GEN campaign ID."),
    name: z.string().min(1).max(255).describe("Ad group name (unique within the campaign)."),
    status: z.enum(["ENABLED", "PAUSED"]).default("ENABLED").describe("Initial status (default: ENABLED)."),
    channel_strategy: z
      .enum(["ALL_CHANNELS", "ALL_OWNED_AND_OPERATED_CHANNELS"])
      .optional()
      .describe(
        "Run on all channels (ALL_CHANNELS: YouTube, Discover, Gmail, Display) or only Google-owned ones " +
          "(ALL_OWNED_AND_OPERATED_CHANNELS: no Display). Provide this OR selected_channels; default ALL_CHANNELS.",
      ),
    selected_channels: z
      .array(z.enum(SELECTABLE_CHANNELS))
      .min(1)
      .optional()
      .describe("Hand-picked channels. Provide this OR channel_strategy."),
    customer_id: z.string().optional().describe("10-digit account ID. Defaults to GOOGLE_ADS_CUSTOMER_ID."),
    response_format: z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN),
  });

  server.registerTool(
    "google_ads_create_demand_gen_ad_group",
    {
      title: "Create Demand Gen Ad Group",
      description: `Create an ad group under a DEMAND_GEN campaign, with channel controls deciding where its ads run.

Channels: choose a channel_strategy (ALL_CHANNELS — default — or ALL_OWNED_AND_OPERATED_CHANNELS, which drops Display), or hand-pick selected_channels from YOUTUBE_IN_STREAM, YOUTUBE_IN_FEED, YOUTUBE_SHORTS, DISCOVER, GMAIL, DISPLAY. Video-only channels (in-stream, Shorts) only serve video ads: an ad group limited to them returns a warning, and image/carousel ads in it will not run.

Args:
  - campaign_id (string) / name (string) / status ('ENABLED' default | 'PAUSED')
  - channel_strategy (enum, optional) | selected_channels (enum[], optional): at most one
  - customer_id (string, optional)
  - response_format ('markdown' | 'json')

Returns (json): { "resource_name": string, "ad_group_id": string, "campaign_id": string, "customer_id": string }

Next: google_ads_create_demand_gen_multi_asset_ad, google_ads_create_demand_gen_video_ad or google_ads_create_demand_gen_carousel_ad.`,
      inputSchema: adGroupInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        if (args.channel_strategy && args.selected_channels) {
          return fail("Provide at most one of 'channel_strategy' or 'selected_channels'.");
        }
        const customer = getCustomer(args.customer_id);
        const customerId = customer.credentials.customer_id;
        const campaignId = digits(args.campaign_id);

        const channelControls: resources.AdGroup.DemandGenAdGroupSettings.IDemandGenChannelControls =
          args.selected_channels
            ? {
                channel_config: "SELECTED_CHANNELS",
                selected_channels: {
                  youtube_in_stream: args.selected_channels.includes("YOUTUBE_IN_STREAM"),
                  youtube_in_feed: args.selected_channels.includes("YOUTUBE_IN_FEED"),
                  youtube_shorts: args.selected_channels.includes("YOUTUBE_SHORTS"),
                  discover: args.selected_channels.includes("DISCOVER"),
                  gmail: args.selected_channels.includes("GMAIL"),
                  display: args.selected_channels.includes("DISPLAY"),
                },
              }
            : { channel_config: "CHANNEL_STRATEGY", channel_strategy: args.channel_strategy ?? "ALL_CHANNELS" };

        const adGroup: resources.IAdGroup = {
          campaign: `customers/${customerId}/campaigns/${campaignId}`,
          name: args.name,
          status: args.status,
          demand_gen_ad_group_settings: { channel_controls: channelControls },
        };
        const resp = await customer.adGroups.create([adGroup]);
        const resourceName = resp.results?.[0]?.resource_name ?? "";
        if (!resourceName) return fail("Ad group creation returned no resource name.");

        const output = {
          resource_name: resourceName,
          ad_group_id: idFromResourceName(resourceName),
          campaign_id: campaignId,
          customer_id: customerId,
        };
        const channelsText = args.selected_channels
          ? args.selected_channels.join(", ")
          : (args.channel_strategy ?? "ALL_CHANNELS");
        const videoOnly = !!args.selected_channels?.every((c) => VIDEO_ONLY_CHANNELS.has(c));
        const warning = videoOnly
          ? "Only video channels are selected (YouTube in-stream / Shorts): image and carousel ads in this ad group will not serve — use google_ads_create_demand_gen_video_ad."
          : "";
        const fullOutput = warning ? { ...output, warning } : output;
        const text =
          args.response_format === ResponseFormat.JSON
            ? toJson(fullOutput)
            : `✅ Created Demand Gen ad group **${args.name}** (${output.ad_group_id}) in campaign ${campaignId}.\n` +
              `- **Channels**: ${channelsText}\n- **Resource**: \`${resourceName}\`` +
              (warning ? `\n- ⚠️ ${warning}` : "");
        return ok(text, fullOutput);
      } catch (error) {
        return fail(formatGoogleAdsError(error));
      }
    },
  );

  // ---- create_demand_gen_multi_asset_ad --------------------------------------
  const multiAssetInput = z.object({
    ...commonAdFields,
    headlines: z.array(z.string().min(1).max(40)).min(1).max(5).describe("1-5 headlines (≤40 chars)."),
    descriptions: z.array(z.string().min(1).max(90)).min(1).max(5).describe("1-5 descriptions (≤90 chars)."),
    business_name: z.string().min(1).max(25).describe("Business name (≤25 chars)."),
    marketing_images: z.array(imageRef).max(20).optional().describe("Landscape 1.91:1 images (≥600×314)."),
    square_marketing_images: z.array(imageRef).max(20).optional().describe("Square 1:1 images (≥300×300)."),
    portrait_marketing_images: z.array(imageRef).max(20).optional().describe("Portrait 4:5 images (≥480×600)."),
    logo_images: z.array(imageRef).min(1).max(5).describe("1-5 square 1:1 logos (≥128×128)."),
    call_to_action_text: z
      .string()
      .max(30)
      .optional()
      .describe("Call-to-action label, e.g. 'Shop now', 'Learn more'. Omit to let Google choose automatically."),
  });

  server.registerTool(
    "google_ads_create_demand_gen_multi_asset_ad",
    {
      title: "Create Demand Gen Image (Multi-Asset) Ad",
      description: `Create a Demand Gen multi-asset (image) ad in a Demand Gen ad group. Images can be existing asset resource names or public URLs (uploaded automatically); all assets and the ad are created in one atomic request.

At least one landscape or square marketing image is required; adding square + portrait images widens reach. Image ads do not serve on video-only channels (YouTube in-stream / Shorts). Image URLs must be public (private/internal addresses are refused) and ≤5 MB; a URL repeated across fields is uploaded once.

Args:
  - ad_group_id (string) / final_url (string) / ad_name (string, optional) / status ('PAUSED' default)
  - headlines (1-5, ≤40) / descriptions (1-5, ≤90) / business_name (≤25)
  - marketing_images / square_marketing_images / portrait_marketing_images (string[], optional; asset RN or URL)
  - logo_images (1-5, asset RN or URL)
  - call_to_action_text (string, optional)
  - customer_id (string, optional) / response_format ('markdown' | 'json')

Returns (json): { "resource_name": string, "ad_id": string, "ad_group_id": string, "assets_created": number, "customer_id": string }`,
      inputSchema: multiAssetInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        if (!args.marketing_images?.length && !args.square_marketing_images?.length) {
          return fail("Provide at least one image in 'marketing_images' or 'square_marketing_images'.");
        }
        const customer = getCustomer(args.customer_id);
        const customerId = customer.credentials.customer_id;
        const adGroupId = digits(args.ad_group_id);
        const builder = new AtomicAdBuilder(customerId, args.ad_name ?? `Demand Gen ad ${adGroupId}`);

        const info: common.IDemandGenMultiAssetAdInfo = {
          headlines: args.headlines.map((text) => ({ text })),
          descriptions: args.descriptions.map((text) => ({ text })),
          business_name: args.business_name,
          marketing_images: await builder.images(args.marketing_images),
          square_marketing_images: await builder.images(args.square_marketing_images),
          portrait_marketing_images: await builder.images(args.portrait_marketing_images),
          logo_images: await builder.images(args.logo_images),
        };
        if (args.call_to_action_text) info.call_to_action_text = args.call_to_action_text;

        const ad: resources.IAd = { final_urls: [args.final_url], demand_gen_multi_asset_ad: info };
        if (args.ad_name) ad.name = args.ad_name;
        const resourceName = await builder.commit(customer, {
          ad_group: `customers/${customerId}/adGroups/${adGroupId}`,
          status: args.status,
          ad,
        });
        if (!resourceName) return fail("Ad creation returned no resource name.");

        const output = adGroupAdOutput(resourceName, adGroupId, customerId, builder.assetOps.length);
        const text =
          args.response_format === ResponseFormat.JSON
            ? toJson(output)
            : `✅ Created Demand Gen image ad ${output.ad_id} in ad group ${adGroupId} (${args.status}).\n` +
              `- New assets uploaded: ${output.assets_created}\n- **Resource**: \`${resourceName}\``;
        return ok(text, output);
      } catch (error) {
        return fail(formatGoogleAdsError(error));
      }
    },
  );

  // ---- create_demand_gen_video_ad --------------------------------------------
  const videoInput = z.object({
    ...commonAdFields,
    youtube_video_ids: z
      .array(z.string().min(1))
      .min(1)
      .max(5)
      .describe("1-5 YouTube video IDs (e.g. 'dQw4w9WgXcQ'), YouTube URLs (watch?v=, youtu.be/, shorts/) or existing video asset resource names."),
    headlines: z.array(z.string().min(1).max(40)).min(1).max(5).describe("1-5 headlines (≤40 chars)."),
    long_headlines: z.array(z.string().min(1).max(90)).min(1).max(5).describe("1-5 long headlines (≤90 chars)."),
    descriptions: z.array(z.string().min(1).max(90)).min(1).max(5).describe("1-5 descriptions (≤90 chars)."),
    business_name: z.string().min(1).max(25).describe("Business name (≤25 chars)."),
    logo_images: z.array(imageRef).min(1).max(5).describe("1-5 square 1:1 logos (asset RN or URL)."),
    call_to_action: z
      .enum(CALL_TO_ACTION_TYPES)
      .optional()
      .describe("Call-to-action button. Omit to let Google choose automatically."),
  });

  server.registerTool(
    "google_ads_create_demand_gen_video_ad",
    {
      title: "Create Demand Gen Video Responsive Ad",
      description: `Create a Demand Gen video responsive ad from YouTube videos. The videos must be public or unlisted on YouTube. YouTube video assets, logos (URLs uploaded automatically), the call-to-action and the ad are created in one atomic request.

Args:
  - ad_group_id (string) / final_url (string) / ad_name (string, optional) / status ('PAUSED' default)
  - youtube_video_ids (1-5 IDs, YouTube URLs or video asset RNs)
  - headlines (1-5, ≤40) / long_headlines (1-5, ≤90) / descriptions (1-5, ≤90) / business_name (≤25)
  - logo_images (1-5, asset RN or URL)
  - call_to_action (enum, optional): LEARN_MORE, SHOP_NOW, BUY_NOW, SIGN_UP, …
  - customer_id (string, optional) / response_format ('markdown' | 'json')

Returns (json): { "resource_name": string, "ad_id": string, "ad_group_id": string, "assets_created": number, "customer_id": string }`,
      inputSchema: videoInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const customer = getCustomer(args.customer_id);
        const customerId = customer.credentials.customer_id;
        const adGroupId = digits(args.ad_group_id);
        const builder = new AtomicAdBuilder(customerId, args.ad_name ?? `Demand Gen video ad ${adGroupId}`);

        const videoIds: string[] = [];
        for (const raw of args.youtube_video_ids) {
          if (ASSET_RN_RE.test(raw.trim())) {
            videoIds.push(raw.trim());
            continue;
          }
          const id = youtubeVideoId(raw);
          if (!id) return fail(`Could not read a YouTube video ID from '${raw}'. Use the 11-character ID or a YouTube link.`);
          videoIds.push(id);
        }
        // Duplicates collapse to one video, so each YouTube video asset is created once.
        const videos: common.IAdVideoAsset[] = [...new Set(videoIds)].map((v) => ({
          asset: ASSET_RN_RE.test(v) ? v : builder.addAsset({ youtube_video_asset: { youtube_video_id: v } }),
        }));

        const info: common.IDemandGenVideoResponsiveAdInfo = {
          videos,
          headlines: args.headlines.map((text) => ({ text })),
          long_headlines: args.long_headlines.map((text) => ({ text })),
          descriptions: args.descriptions.map((text) => ({ text })),
          business_name: { text: args.business_name },
          logo_images: await builder.images(args.logo_images),
        };
        if (args.call_to_action) {
          info.call_to_actions = [
            { asset: builder.addAsset({ call_to_action_asset: { call_to_action: args.call_to_action } }) },
          ];
        }

        const ad: resources.IAd = { final_urls: [args.final_url], demand_gen_video_responsive_ad: info };
        if (args.ad_name) ad.name = args.ad_name;
        const resourceName = await builder.commit(customer, {
          ad_group: `customers/${customerId}/adGroups/${adGroupId}`,
          status: args.status,
          ad,
        });
        if (!resourceName) return fail("Ad creation returned no resource name.");

        const output = adGroupAdOutput(resourceName, adGroupId, customerId, builder.assetOps.length);
        const text =
          args.response_format === ResponseFormat.JSON
            ? toJson(output)
            : `✅ Created Demand Gen video ad ${output.ad_id} in ad group ${adGroupId} (${args.status}).\n` +
              `- Videos: ${args.youtube_video_ids.length}, new assets created: ${output.assets_created}\n- **Resource**: \`${resourceName}\``;
        return ok(text, output);
      } catch (error) {
        return fail(formatGoogleAdsError(error));
      }
    },
  );

  // ---- create_demand_gen_carousel_ad -----------------------------------------
  const cardSchema = z.object({
    headline: z.string().min(1).max(40).describe("Card headline (≤40 chars)."),
    final_url: z.string().url().describe("Card landing page URL."),
    marketing_image: imageRef.optional().describe("Landscape 1.91:1 image (asset RN or URL)."),
    square_marketing_image: imageRef.optional().describe("Square 1:1 image (asset RN or URL)."),
    portrait_marketing_image: imageRef.optional().describe("Portrait 4:5 image (asset RN or URL)."),
    call_to_action_text: z.string().max(30).optional().describe("Card CTA label, e.g. 'Shop now'."),
  });

  const carouselInput = z.object({
    ...commonAdFields,
    headline: z.string().min(1).max(40).describe("Ad headline (≤40 chars)."),
    description: z.string().min(1).max(90).describe("Ad description (≤90 chars)."),
    business_name: z.string().min(1).max(25).describe("Business name (≤25 chars)."),
    logo_image: imageRef.describe("Square 1:1 logo (asset RN or URL)."),
    cards: z.array(cardSchema).min(2).max(10).describe("2-10 carousel cards. All cards must use the same image aspect ratio."),
    call_to_action_text: z.string().max(30).optional().describe("Ad CTA label, e.g. 'Shop now'."),
  });

  server.registerTool(
    "google_ads_create_demand_gen_carousel_ad",
    {
      title: "Create Demand Gen Carousel Ad",
      description: `Create a Demand Gen carousel ad: 2-10 swipeable cards, each with its own image, headline and landing page. Carousel-card assets, images (URLs uploaded automatically) and the ad are created in one atomic request.

Every card needs at least one image (marketing_image or square_marketing_image), and all cards should share the same aspect ratio. Carousel ads do not serve on video-only channels (YouTube in-stream / Shorts). Image URLs must be public and ≤5 MB; a URL shared by several cards is uploaded once.

Args:
  - ad_group_id (string) / final_url (string) / ad_name (string, optional) / status ('PAUSED' default)
  - headline (≤40) / description (≤90) / business_name (≤25) / logo_image (asset RN or URL)
  - cards (2-10): each { headline, final_url, marketing_image?, square_marketing_image?, portrait_marketing_image?, call_to_action_text? }
  - call_to_action_text (string, optional)
  - customer_id (string, optional) / response_format ('markdown' | 'json')

Returns (json): { "resource_name": string, "ad_id": string, "ad_group_id": string, "assets_created": number, "customer_id": string }`,
      inputSchema: carouselInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const missing = args.cards.findIndex((c) => !c.marketing_image && !c.square_marketing_image);
        if (missing >= 0) {
          return fail(`Card ${missing + 1} needs a 'marketing_image' or 'square_marketing_image'.`);
        }
        const customer = getCustomer(args.customer_id);
        const customerId = customer.credentials.customer_id;
        const adGroupId = digits(args.ad_group_id);
        const builder = new AtomicAdBuilder(customerId, args.ad_name ?? `Demand Gen carousel ${adGroupId}`);

        const cards: common.IAdDemandGenCarouselCardAsset[] = [];
        for (const card of args.cards) {
          const cardAsset: common.IDemandGenCarouselCardAsset = { headline: card.headline };
          if (card.marketing_image) cardAsset.marketing_image_asset = await builder.image(card.marketing_image);
          if (card.square_marketing_image) cardAsset.square_marketing_image_asset = await builder.image(card.square_marketing_image);
          if (card.portrait_marketing_image) cardAsset.portrait_marketing_image_asset = await builder.image(card.portrait_marketing_image);
          if (card.call_to_action_text) cardAsset.call_to_action_text = card.call_to_action_text;
          cards.push({
            asset: builder.addAsset({ final_urls: [card.final_url], demand_gen_carousel_card_asset: cardAsset }),
          });
        }

        const info: common.IDemandGenCarouselAdInfo = {
          headline: { text: args.headline },
          description: { text: args.description },
          business_name: args.business_name,
          logo_image: { asset: await builder.image(args.logo_image) },
          carousel_cards: cards,
        };
        if (args.call_to_action_text) info.call_to_action_text = args.call_to_action_text;

        const ad: resources.IAd = { final_urls: [args.final_url], demand_gen_carousel_ad: info };
        if (args.ad_name) ad.name = args.ad_name;
        const resourceName = await builder.commit(customer, {
          ad_group: `customers/${customerId}/adGroups/${adGroupId}`,
          status: args.status,
          ad,
        });
        if (!resourceName) return fail("Ad creation returned no resource name.");

        const output = adGroupAdOutput(resourceName, adGroupId, customerId, builder.assetOps.length);
        const text =
          args.response_format === ResponseFormat.JSON
            ? toJson(output)
            : `✅ Created Demand Gen carousel ad ${output.ad_id} (${args.cards.length} cards) in ad group ${adGroupId} (${args.status}).\n` +
              `- New assets created: ${output.assets_created}\n- **Resource**: \`${resourceName}\``;
        return ok(text, output);
      } catch (error) {
        return fail(formatGoogleAdsError(error));
      }
    },
  );
}
