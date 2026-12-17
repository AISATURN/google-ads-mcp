# google-ads-mcp-server

An [MCP](https://modelcontextprotocol.io) server for **creating and managing Google Ads campaigns** via the Google Ads API. It gives an LLM agent the tools to discover accounts, build a complete Search campaign end-to-end (budget → campaign → ad group → keywords → ad), manage campaign status, and pull performance data.

Built with TypeScript, the official [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk), and the [`google-ads-api`](https://github.com/Opteo/google-ads-api) library (Google Ads API **v23**). Runs locally over **stdio**.

---

## Tools

| Tool | What it does | Mutates? |
| --- | --- | --- |
| `google_ads_list_accessible_customers` | List account IDs the credentials can access | read |
| `google_ads_list_campaigns` | List campaigns (status, channel, budget) | read |
| `google_ads_run_gaql` | Run any GAQL query (flexible read escape hatch) | read |
| `google_ads_get_campaign_performance` | Per-campaign metrics over a date range | read |
| `google_ads_create_campaign_budget` | Create a (reusable) budget | create |
| `google_ads_create_campaign` | Create a campaign (+ inline budget, bidding strategy) | create |
| `google_ads_update_campaign_status` | Enable / pause / remove a campaign | update |
| `google_ads_create_ad_group` | Create an ad group inside a campaign | create |
| `google_ads_add_keywords` | Add keywords to an ad group | create |
| `google_ads_create_responsive_search_ad` | Create a responsive search ad (RSA) | create |

**Safety defaults:** campaigns and ads are created **PAUSED** so nothing spends until you explicitly enable them with `google_ads_update_campaign_status`.

---

## Prerequisites

1. **A Google Ads account** and a **Manager (MCC) account** (the developer token lives under the MCC).
2. **A Google Cloud project** with the **Google Ads API enabled**.
3. **Node.js 18+** (tested on Node 25).

You will need five values, supplied as environment variables:

| Variable | Required | Where it comes from |
| --- | --- | --- |
| `GOOGLE_ADS_DEVELOPER_TOKEN` | ✅ | Google Ads MCC → Tools & Settings → **API Center** |
| `GOOGLE_ADS_CLIENT_ID` | ✅ | Google Cloud Console → APIs & Services → **Credentials** (OAuth client) |
| `GOOGLE_ADS_CLIENT_SECRET` | ✅ | same OAuth client |
| `GOOGLE_ADS_REFRESH_TOKEN` | ✅ | OAuth2 consent flow (see below), scope `https://www.googleapis.com/auth/adwords` |
| `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | optional | Your MCC account ID (digits only). Set when operating on a sub-account. |
| `GOOGLE_ADS_CUSTOMER_ID` | optional | Default advertising account ID, so tools don't need it each call. |

### Getting the credentials

**Developer token** — In your Google Ads **manager** account: *Tools & Settings → Setup → API Center*. New tokens start in **test** mode (work only against test accounts); apply for **Basic** access to use them on production accounts.

**OAuth client** — In Google Cloud Console: *APIs & Services → Credentials → Create Credentials → OAuth client ID → Desktop app*. Copy the **client ID** and **client secret**.

**Refresh token** — The fastest path is the [OAuth 2.0 Playground](https://developers.google.com/oauthplayground):
1. Click the gear (⚙️) → check **"Use your own OAuth credentials"** → paste your client ID/secret.
2. In *Step 1*, enter the scope `https://www.googleapis.com/auth/adwords` and authorize.
3. In *Step 2*, click **Exchange authorization code for tokens** → copy the **refresh token**.

> Make sure the OAuth client used in the Playground is the **same** client ID/secret you put in the env vars, or you'll get `invalid_grant`.

---

## Install & build

```bash
cd /Users/harunketenci/Desktop/projects/MCP/google-ads
npm install
npm run build
```

Quick check (no credentials needed):

```bash
node dist/index.js --help
```

---

## Configure your MCP client

### Claude Code (CLI)

```bash
claude mcp add google-ads \
  --env GOOGLE_ADS_DEVELOPER_TOKEN=your_token \
  --env GOOGLE_ADS_CLIENT_ID=your_client_id \
  --env GOOGLE_ADS_CLIENT_SECRET=your_client_secret \
  --env GOOGLE_ADS_REFRESH_TOKEN=your_refresh_token \
  --env GOOGLE_ADS_LOGIN_CUSTOMER_ID=1234567890 \
  --env GOOGLE_ADS_CUSTOMER_ID=2345678901 \
  -- node /Users/harunketenci/Desktop/projects/MCP/google-ads/dist/index.js
```

### Claude Desktop / generic MCP config

Add to your client's MCP server config (e.g. `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "google-ads": {
      "command": "node",
      "args": ["/Users/harunketenci/Desktop/projects/MCP/google-ads/dist/index.js"],
      "env": {
        "GOOGLE_ADS_DEVELOPER_TOKEN": "your_token",
        "GOOGLE_ADS_CLIENT_ID": "your_client_id",
        "GOOGLE_ADS_CLIENT_SECRET": "your_client_secret",
        "GOOGLE_ADS_REFRESH_TOKEN": "your_refresh_token",
        "GOOGLE_ADS_LOGIN_CUSTOMER_ID": "1234567890",
        "GOOGLE_ADS_CUSTOMER_ID": "2345678901"
      }
    }
  }
}
```

---

## Remote deployment (Vercel + claude.ai Custom Connector)

The steps above run this server **locally over stdio** (Claude Code, Claude Desktop). To add it as a **Custom Connector** in claude.ai (Settings → Connectors), it needs to be reachable over HTTPS — claude.ai's servers make outbound requests to it, so a purely local process can't be added there directly.

This repo also ships an HTTP entrypoint (`api/*.ts`) that deploys to **Vercel** (Node.js runtime — required because `google-ads-api` uses gRPC under the hood, which doesn't run on edge/Workers runtimes). It's gated by a minimal, self-issued OAuth 2.1 (authorization code + PKCE) flow with a single password, since claude.ai's connector UI only supports no-auth or OAuth — there's no field for a static bearer token, and this connector can spend real money on your ad account.

### 1. Set environment variables on Vercel

In addition to the five `GOOGLE_ADS_*` variables above, set:

| Variable | Required | Notes |
| --- | --- | --- |
| `MCP_OWNER_PASSWORD` | ✅ | **Your** password — unrestricted access to every account the credentials can reach. Long random string (not a memorized phrase) — e.g. `openssl rand -base64 24`. Gates the `/api/authorize` login page. |
| `MCP_USERS` | — | Optional JSON array of extra users, each locked to specific ad accounts. See [Sharing access](#sharing-access-with-someone-else) below. |
| `MCP_USER_<ID>` | — | One extra user per variable — `MCP_USER_GOOPLAST={"password":"...","customer_ids":["5660353352"]}`. Same effect as an entry in `MCP_USERS`, and the better way to add someone: see [Sharing access](#sharing-access-with-someone-else). |
| `MCP_JWT_SECRET` | ✅ | Signs/verifies all OAuth tokens — e.g. `openssl rand -base64 32`. **Rotating this instantly revokes every outstanding token** (the incident-response path — there's no database to revoke individual tokens). |
| `MCP_PUBLIC_URL` | ✅ | The deployment's base URL, no trailing slash (e.g. `https://your-project.vercel.app`). Used as the OAuth issuer/audience — must exactly match the real deployed domain. |

```bash
vercel env add MCP_OWNER_PASSWORD
vercel env add MCP_JWT_SECRET
vercel env add MCP_PUBLIC_URL
# ...plus the six GOOGLE_ADS_* / login/customer vars from the table above
```

### Sharing access with someone else

The Google Ads credentials are always yours — there is one refresh token and it
belongs to the account owner. What `MCP_USERS` adds is a way to let someone else
drive that connection while confined to the ad accounts you name:

```json
[
  { "id": "xenon", "password": "<openssl rand -base64 24>", "customer_ids": ["8392105733"] }
]
```

Prefer declaring each person in their own variable instead — same fields, minus
the `id` (which comes from the name) — because Vercel stores these values
write-only:

```bash
vercel env add MCP_USER_GOOPLAST production
# {"password":"<openssl rand -base64 18>","customer_ids":["5660353352"]}
```

With one variable per person you can add or revoke somebody without first
reading back — and therefore rewriting — everyone else's password, which a
shared `MCP_USERS` array forces you to do. Both forms are read and merged, so
existing entries keep working.

Redeploy, then hand that person the deployment URL plus *their* password —
nothing else. They add it in claude.ai
as a custom connector exactly like you do, and enter their password on the same
`/api/authorize` page.

What their access looks like:

- Every tool resolves its account through one choke point ([`resolveCustomerId`](src/client.ts)),
  which rejects any customer ID outside their `customer_ids`. Naming another
  account explicitly fails; it is not a UI-level restriction.
- Tool calls with no `customer_id` default to their **first allowed account**, not
  your `GOOGLE_ADS_CUSTOMER_ID`.
- `google_ads_list_accessible_customers` returns only their accounts — your
  other accounts are never disclosed.
- `google_ads_create_customer_client` (creating sub-accounts under your MCC) is
  owner-only.
- Within their own account they have the **full** tool surface, including spend:
  budgets, bids, campaign status. The allowlist bounds *which* account, not what
  they can do inside it.

The allowlist is signed into their OAuth tokens, so refreshing a token can never
widen it. To revoke one person, delete their entry from `MCP_USERS` and redeploy;
to revoke everyone at once, rotate `MCP_JWT_SECRET`.

### 2. Deploy

```bash
vercel --prod
```

### 3. Add it in claude.ai

Settings → Connectors → **Add custom connector** → enter the **`/api/mcp`** URL, not the bare domain:

```
https://your-project.vercel.app/api/mcp
```

The MCP endpoint lives at `/api/mcp`; the site root serves no MCP server, so giving the bare domain fails *after* a successful login with "no MCP server was found at the provided URL". The path also has to match exactly, because access tokens are audience-bound to `MCP_PUBLIC_URL` + `/api/mcp` — an alias path would authorize and then 401 on every call.

Under **OAuth client**, pick **"No client ID — register one automatically"** (Dynamic Client Registration). The server implements RFC 7591 at `/api/register` and advertises it in its metadata; it does not advertise support for Anthropic's hosted client metadata (CIMD).

claude.ai then discovers `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, registers itself, and redirects your browser to `/api/authorize` — enter your password there to complete the connection. Once connected, all 42 `google_ads_*` tools are available in chats with the connector enabled.

### Revoking access

- **One user:** delete their `MCP_USER_<ID>` variable (or their object in `MCP_USERS`) and redeploy. Their password stops working immediately; any access token they still hold expires within 10 days (refresh tokens keep working until then only if you *also* rotate the secret below — so rotate it if the revocation is urgent).
- **Everyone:** rotate `MCP_JWT_SECRET` in the Vercel project's env vars and redeploy. This immediately invalidates every issued access/refresh token and authorization code; you'll need to re-authorize the connector in claude.ai afterward.

---

## Typical workflow (launch a Search campaign)

A natural-language request like *"Create a paused search campaign 'Summer Sale' with a 50/day budget, an ad group for running shoes, a few keywords, and an ad"* maps to:

1. `google_ads_create_campaign` — `name: "Summer Sale"`, `channel_type: "SEARCH"`, `daily_budget: 50` (budget created inline, status `PAUSED`).
2. `google_ads_create_ad_group` — `campaign_id` from step 1, `name: "Running Shoes"`.
3. `google_ads_add_keywords` — `ad_group_id` from step 2, `keywords: [{text:"running shoes"}, {text:"buy running shoes", match_type:"PHRASE"}]`.
4. `google_ads_create_responsive_search_ad` — `ad_group_id`, `final_url`, 3+ headlines, 2+ descriptions.
5. `google_ads_update_campaign_status` — `status: "ENABLED"` once you're ready to go live.

Don't know the account ID? Start with `google_ads_list_accessible_customers`.

---

## Notes & limitations

- **Currency & micros:** budgets/bids are entered in your account's currency units (e.g. `50` = 50.00/day). The server converts to "micros" internally.
- **Channel coverage:** `SEARCH`, `DISPLAY` and `DEMAND_GEN` are supported end-to-end (Demand Gen: `google_ads_create_demand_gen_ad_group` plus multi-asset image, video responsive and carousel ad tools). **DSA**: `google_ads_create_campaign` with `dsa_domain` + `dsa_language_code` (or `google_ads_update_campaign_dsa_settings` on an existing Search campaign), page feeds with `google_ads_add_dsa_page_feed`, then `google_ads_create_dsa_ad_group` → `google_ads_add_dynamic_page_targets` (URL / custom label / title / content / category rules) → `google_ads_create_dynamic_search_ad`. **Performance Max**: `google_ads_create_pmax_campaign` builds budget, campaign, targeting, brand assets, the first asset group and its assets (plus Merchant Center link and listing group for retail) in one atomic request; more asset groups with `google_ads_create_asset_group`, product filters with `google_ads_set_pmax_listing_groups`. `SHOPPING` and `VIDEO` campaigns can be *created*, but need extra setup not covered by this server.
- **Bidding strategies:** `MANUAL_CPC`, `MAXIMIZE_CLICKS` (default — no conversion tracking required), `MAXIMIZE_CONVERSIONS`, `MAXIMIZE_CONVERSION_VALUE` (optional `target_roas`).
- **Atomicity:** when `create_campaign` makes a budget inline and the campaign step then fails, the budget may remain. Reuse it or remove it manually.
- **GAQL is read-only**, so `google_ads_run_gaql` can never modify the account. Field reference: <https://developers.google.com/google-ads/api/fields/v23/overview>.

---

## Development

```bash
npm run dev     # tsx watch mode
npm run build   # compile to dist/
npm start       # run the compiled server
```

### Manual testing with MCP Inspector

```bash
GOOGLE_ADS_DEVELOPER_TOKEN=... GOOGLE_ADS_CLIENT_ID=... GOOGLE_ADS_CLIENT_SECRET=... \
GOOGLE_ADS_REFRESH_TOKEN=... GOOGLE_ADS_CUSTOMER_ID=... \
npx @modelcontextprotocol/inspector node dist/index.js
```

Then call `google_ads_list_accessible_customers` first to confirm authentication, then explore the other tools.

## Project structure

```
src/
├── index.ts            # stdio entry point: env validation, argv handling, stdio transport
├── server.ts           # buildMcpServer(): shared tool registration (used by stdio + HTTP entrypoints)
├── client.ts           # auth, client/Customer factories, micros + error formatting
├── constants.ts        # server metadata and string-enum option lists
├── format.ts           # response-format enum, result builders, char-limit guard
├── scope.ts            # per-request access scope (which accounts the caller may touch)
├── http/                # remote-deployment support (OAuth + metadata), unused by the stdio path
│   ├── auth.ts          # stateless JWT sign/verify for auth codes, access + refresh tokens
│   ├── users.ts          # env-declared user directory (MCP_OWNER_PASSWORD, MCP_USERS)
│   ├── env.ts            # env var helpers (MCP_PUBLIC_URL, MCP_JWT_SECRET, ...)
│   └── metadata.ts       # .well-known OAuth/MCP discovery document builders
└── tools/               # one file per tool group, each exporting registerXTools(server)

api/                    # Vercel serverless functions (Node runtime) — the HTTP entrypoint
├── mcp.ts               # MCP Streamable HTTP endpoint, bearer-token gated
├── authorize.ts          # OAuth authorization endpoint (password form)
├── token.ts              # OAuth token endpoint (code/refresh exchange)
├── register.ts            # minimal Dynamic Client Registration endpoint
└── well-known/            # served at /.well-known/... via vercel.json rewrites
```

## License

MIT
