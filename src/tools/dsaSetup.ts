/**
 * DSA campaign-level setup: write the dynamic_search_ads_setting (domain,
 * language, page-feed-only) on an existing Search campaign, and create a DSA
 * page feed (PAGE_FEED asset set of URLs + custom labels) linked to campaigns.
 * Together with google_ads_create_campaign's dsa_* params and the ad-group
 * tools in dsa.ts this covers a DSA build from scratch.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { enums, type MutateOperation, type resources } from "google-ads-api";
import { z } from "zod";
import { getCustomer, formatGoogleAdsError } from "../client.js";
import { ResponseFormat, ok, fail, toJson } from "../format.js";
import { normalizeDomain } from "./campaigns.js";

function idFromResourceName(rn: string | null | undefined): string {
  return rn?.split("/").pop() ?? "";
}

function gaqlString(value: string): string {
  return value.replace(/'/g, "\\'");
}

export function registerDsaSetupTools(server: McpServer): void {
  // ---- update_campaign_dsa_settings -----------------------------------------
  const updateInput = z.object({
    campaign_id: z.string().describe("Numeric SEARCH campaign ID."),
    domain: z.string().min(1).optional().describe("Website domain (e.g. 'example.com'; a pasted URL is reduced to its host)."),
    language_code: z.string().min(2).max(5).optional().describe("Language of the site's pages (e.g. 'tr', 'en')."),
    use_supplied_urls_only: z
      .boolean()
      .optional()
      .describe("true = serve only on URLs from attached page feeds; false = crawl the whole domain."),
    customer_id: z.string().optional(),
    response_format: z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN),
  });

  server.registerTool(
    "google_ads_update_campaign_dsa_settings",
    {
      title: "Set / Update Campaign DSA Settings",
      description: `Turn an existing SEARCH campaign into a Dynamic Search Ads campaign, or change its DSA domain, language or page-feed-only flag.

Only the fields you pass change; the rest keep their current values. For a campaign that has no DSA setting yet, domain and language_code are both required.

Args:
  - campaign_id (string)
  - domain (string, optional) / language_code (string, optional) / use_supplied_urls_only (boolean, optional): at least one
  - customer_id (string, optional)
  - response_format ('markdown' | 'json')

Returns (json): { "campaign_id": string, "previous": {...}|null, "updated": {...}, "customer_id": string }`,
      inputSchema: updateInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        if (args.domain === undefined && args.language_code === undefined && args.use_supplied_urls_only === undefined) {
          return fail("Pass at least one of domain, language_code or use_supplied_urls_only.");
        }
        const campaignId = args.campaign_id.replace(/\D/g, "");
        if (!campaignId) return fail(`Invalid campaign_id "${args.campaign_id}".`);
        const customer = getCustomer(args.customer_id);
        const customerId = customer.credentials.customer_id;
        const resourceName = `customers/${customerId}/campaigns/${campaignId}`;

        const rows = await customer.query(
          `SELECT campaign.advertising_channel_type, campaign.dynamic_search_ads_setting.domain_name, ` +
            `campaign.dynamic_search_ads_setting.language_code, campaign.dynamic_search_ads_setting.use_supplied_urls_only ` +
            `FROM campaign WHERE campaign.resource_name = '${gaqlString(resourceName)}' LIMIT 1`,
        );
        const row = rows[0]?.campaign;
        if (!row) return fail(`Campaign ${campaignId} not found.`);
        const channel = String(row.advertising_channel_type);
        if (channel !== "SEARCH" && channel !== String(enums.AdvertisingChannelType.SEARCH)) {
          return fail(`Campaign ${campaignId} is not a SEARCH campaign (channel ${channel}); DSA settings only apply to Search.`);
        }

        const cur = row.dynamic_search_ads_setting;
        const previous = cur?.domain_name
          ? {
              domain: cur.domain_name,
              language_code: cur.language_code ?? "",
              use_supplied_urls_only: Boolean(cur.use_supplied_urls_only),
            }
          : null;
        const updated = {
          domain: args.domain !== undefined ? normalizeDomain(args.domain) : previous?.domain ?? "",
          language_code: args.language_code !== undefined ? args.language_code.toLowerCase() : previous?.language_code ?? "",
          use_supplied_urls_only: args.use_supplied_urls_only ?? previous?.use_supplied_urls_only ?? false,
        };
        if (!updated.domain || !updated.language_code) {
          return fail("This campaign has no DSA setting yet — pass both 'domain' and 'language_code'.");
        }

        const update: resources.ICampaign = {
          resource_name: resourceName,
          dynamic_search_ads_setting: {
            domain_name: updated.domain,
            language_code: updated.language_code,
            use_supplied_urls_only: updated.use_supplied_urls_only,
          },
        };
        await customer.campaigns.update([update]);

        const output = { campaign_id: campaignId, previous, updated, customer_id: customerId };
        const text =
          args.response_format === ResponseFormat.JSON
            ? toJson(output)
            : [
                `✅ Campaign ${campaignId} DSA settings ${previous ? "updated" : "set"}:`,
                `- Domain: ${previous ? `${previous.domain} → ` : ""}**${updated.domain}**`,
                `- Language: ${previous ? `${previous.language_code} → ` : ""}**${updated.language_code}**`,
                `- Page feed only: ${previous ? `${previous.use_supplied_urls_only} → ` : ""}**${updated.use_supplied_urls_only}**`,
              ].join("\n");
        return ok(text, output);
      } catch (error) {
        return fail(formatGoogleAdsError(error));
      }
    },
  );

  // ---- add_dsa_page_feed -----------------------------------------------------
  const feedInput = z.object({
    pages: z
      .array(
        z.object({
          url: z.string().url().describe("Page URL (must be on the campaign's DSA domain)."),
          labels: z
            .array(z.string().min(1).max(80))
            .max(10)
            .optional()
            .describe("Custom labels; target them with google_ads_add_dynamic_page_targets operand CUSTOM_LABEL."),
        }),
      )
      .min(1)
      .max(1000)
      .describe("Pages to put in the feed."),
    feed_name: z.string().min(1).max(255).optional().describe("Name of a NEW page feed. Provide this OR asset_set_resource_name."),
    asset_set_resource_name: z
      .string()
      .optional()
      .describe("Existing PAGE_FEED asset set to append to. Provide this OR feed_name."),
    campaign_ids: z
      .array(z.string())
      .max(20)
      .optional()
      .describe("DSA campaigns to attach the (new) feed to."),
    customer_id: z.string().optional(),
    response_format: z.nativeEnum(ResponseFormat).default(ResponseFormat.MARKDOWN),
  });

  server.registerTool(
    "google_ads_add_dsa_page_feed",
    {
      title: "Add DSA Page Feed",
      description: `Create a DSA page feed (a PAGE_FEED asset set of URLs with optional custom labels) and attach it to DSA campaigns — or append pages to an existing feed. Everything runs in one atomic request.

Use it to (a) target specific pages by label (google_ads_add_dynamic_page_targets with operand CUSTOM_LABEL), or (b) restrict a campaign to feed URLs only (google_ads_update_campaign_dsa_settings use_supplied_urls_only=true).

Args:
  - pages (array, 1-1000): each { url, labels?: string[] }
  - feed_name (string) | asset_set_resource_name (string): exactly one
  - campaign_ids (string[], optional): campaigns to link the feed to
  - customer_id (string, optional)
  - response_format ('markdown' | 'json')

Returns (json): { "asset_set_resource_name": string, "pages_added": number, "linked_campaigns": string[], "customer_id": string }`,
      inputSchema: feedInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const hasName = typeof args.feed_name === "string" && args.feed_name.length > 0;
        const hasRn = typeof args.asset_set_resource_name === "string" && args.asset_set_resource_name.length > 0;
        if (hasName === hasRn) return fail("Provide exactly one of 'feed_name' (new feed) or 'asset_set_resource_name' (existing feed).");

        const customer = getCustomer(args.customer_id);
        const customerId = customer.credentials.customer_id;
        const assetSet = hasRn ? (args.asset_set_resource_name as string) : `customers/${customerId}/assetSets/-1`;

        const ops: MutateOperation<unknown>[] = [];
        if (!hasRn) {
          ops.push({
            entity: "asset_set",
            operation: "create",
            resource: { resource_name: assetSet, name: args.feed_name, type: "PAGE_FEED" } as resources.IAssetSet,
          });
        }
        args.pages.forEach((p, i) => {
          const asset = `customers/${customerId}/assets/-${i + 2}`;
          ops.push({
            entity: "asset",
            operation: "create",
            resource: { resource_name: asset, page_feed_asset: { page_url: p.url, labels: p.labels ?? [] } } as resources.IAsset,
          });
          ops.push({
            entity: "asset_set_asset",
            operation: "create",
            resource: { asset_set: assetSet, asset } as resources.IAssetSetAsset,
          });
        });
        const linked: string[] = [];
        for (const raw of args.campaign_ids ?? []) {
          const id = raw.replace(/\D/g, "");
          if (!id) return fail(`Invalid campaign id "${raw}".`);
          linked.push(id);
          ops.push({
            entity: "campaign_asset_set",
            operation: "create",
            resource: { campaign: `customers/${customerId}/campaigns/${id}`, asset_set: assetSet } as resources.ICampaignAssetSet,
          });
        }

        const resp = await customer.mutateResources(ops);
        const finalSet = hasRn
          ? assetSet
          : resp.mutate_operation_responses?.[0]?.asset_set_result?.resource_name ?? "";

        const output = {
          asset_set_resource_name: finalSet,
          asset_set_id: idFromResourceName(finalSet),
          pages_added: args.pages.length,
          linked_campaigns: linked,
          customer_id: customerId,
        };
        const text =
          args.response_format === ResponseFormat.JSON
            ? toJson(output)
            : [
                `✅ ${hasRn ? "Appended" : "Created page feed with"} ${args.pages.length} page(s)${hasName ? ` — **${args.feed_name}**` : ""}.`,
                `- Asset set: \`${finalSet}\``,
                linked.length ? `- Linked to campaign(s): ${linked.join(", ")}` : `- Not linked to any campaign.`,
              ].join("\n");
        return ok(text, output);
      } catch (error) {
        return fail(formatGoogleAdsError(error));
      }
    },
  );
}
