# AI Session Analysis

A local Vite + React dashboard that analyzes sessions from Claude Code, Codex,
Pi, OpenCode, and Antigravity: models used, estimated cost, message counts,
tool usage, subagent activity, and per-session drill-downs.

The default local stores are:

- Claude Code: `~/.claude/projects/**/*.jsonl`
- Codex: `~/.codex/sessions/**/*.jsonl`
- Pi: `~/.pi/agent/sessions/**/*.jsonl`
- OpenCode: `~/.local/share/opencode/opencode.db`
- Antigravity: `~/.gemini/antigravity/`, `~/.gemini/antigravity-cli/`, and
  `~/.t3/userdata/providers/antigravity/` (`brain/<id>/.system_generated/logs/transcript.jsonl`
  and `conversation_summaries.db`)

## How it works

The Vite dev server includes a middleware plugin (`server/api.ts`) that scans
these stores **server-side** (the data can be hundreds of MB — transcripts and
databases never ship raw to the browser). Parsed per-session stats are cached by
file/database modification state, so the first scan is the slow one and
refreshes are cheap.

The browser only downloads what the current view shows; aggregation runs on
the server (`server/views.ts`, reusing `src/aggregate.ts`), cached per scan
generation, pricing and minute, and served gzipped with an ETag.

- `GET /api/meta` — header counts, sync status, filter options
- `GET /api/overview?granularity=&range=` — totals, chart buckets, model/project/tool tables
- `GET /api/sessions?sort=&desc=&q=&windowMs=&offset=&limit=&host=&source=&project=` — one page of table rows
- `GET /api/session?project=&id=` — full drill-down with an event timeline
- `GET /api/stats` — every session in full (large; kept for scripts)

The view endpoints take an optional `pricing` param (the Pricing tab's JSON
table); the app omits it when the defaults are in use.

Codex rollouts that Codex has compressed to `.jsonl.zst` are read too. When
both copies of a thread exist, the uncompressed one wins.

Claude subagent transcripts and OpenCode child sessions are parsed and
attributed to their parent session.

Token usage is deduplicated by API message id (streamed messages repeat the
usage block across multiple JSONL records).

## Direct graph links

Open Overview with the past week's daily graph:

```text
https://ai-session-analysis.etdofresh.com/?granularity=day&range=1w#/overview
```

Optional query parameters override this browser's saved Overview preferences:

- `granularity`: `day` or `hour`.
- `range`: daily `1w`, `1m`, `3m`, `6m`, `1y`, `all`; hourly `6h`,
  `12h`, `24h`, `48h`, `120h`, `168h`.
- `modelView`: `simple` or `broken-out`.
- `costBasis`: `api` or `wallet`.

Missing or invalid values fall back to saved preferences, then defaults.
Overrides apply when Overview opens, including after unlocking the site, and do
not overwrite the corresponding saved preferences. Controls still work during
that visit; reloading the link reapplies its settings. Reset view clears the
Overview query parameters as well as saved settings. `#/overview` selects the
Overview tab, with the daily/hourly trend as its first graph.

## Cost estimates

Claude Code transcripts record token usage but **not** billed cost. The app
computes estimates from an editable pricing table (Pricing tab, persisted to
localStorage). Claude defaults follow the official pricing docs (June 2026):
Fable/Mythos 5 at $10/$50 per MTok, Opus 4.5–4.8 at $5/$25, deprecated Opus
4.0/4.1 at $15/$75, Sonnet at $3/$15, Haiku 4.5 at $1/$5. GLM/GPT/Gemini rows
are approximations except exact named OpenAI rows such as GPT-6 Astra at
$10 input / $1 cached input / $50 output per MTok. Cache-write pricing distinguishes 5m vs 1h ephemeral
entries. Caveat: fast mode (premium Opus pricing) is not detected, and
subscription plans (Pro/Max) don't bill per token — treat costs as
API-equivalent value, not an invoice.

## Run

```sh
npm install
npm run dev    # http://localhost:5180
```

Override nonstandard local stores with `CLAUDE_PROJECTS_DIR`,
`CODEX_SESSIONS_DIR`, `PI_SESSIONS_DIR`, `OPENCODE_DATA_DIR`,
`ANTIGRAVITY_DESKTOP_DIR`, `ANTIGRAVITY_CLI_DIR`, or `ANTIGRAVITY_T3_DIR`.

Configured remote hosts are synced into `~/.ai-remotes` too. OpenCode sync
copies only `opencode.db` and its WAL companions, deliberately excluding its
large snapshot and tool-output directories. Antigravity sync copies only
`transcript.jsonl` and `conversation_summaries.db*`, excluding binaries,
caches, chunks, media, and OAuth tokens.

To include a locally mounted container volume (such as a hosted T3 Code server
volume) without SSH, set `AI_MOUNTED_HOSTS` to a JSON object mapping host
labels to absolute source directories (`projectsDir`, `codexDir`, `piDir`,
`opencodeDir`, `antigravityDirs`). Mounted hosts are synced append-only into
the archive volume via local rsync.

## Dokploy/container deployment

The included Dockerfile runs the same Vite API/UI server on port 5180. Set
`AI_REMOTE_HOSTS` to the SSH source hosts and mount the declared
`/data` volume so the append-only staging archive and dedicated SSH key survive
redeploys. `AI_DISABLE_LOCAL=1` (the image default) prevents a phantom
container-local host from appearing in the dashboard. `/healthz` is a
non-scanning liveness endpoint.

Dashboard-wide settings are `AI_REMOTE_HOSTS`, `AI_REMOTE_CACHE`,
`AI_LOCAL_LABEL`, `AI_DISABLE_LOCAL`, and `AI_SYNC_TTL_MS`. Their former
`CLAUDE_` names remain supported as fallbacks; `AI_` takes precedence. An
existing `~/.claude-remotes` archive is reused automatically rather than
abandoned. Set `AI_REMOTE_CACHE` explicitly to select another archive.
`CLAUDE_PROJECTS_DIR` still names the Claude Code source, not the dashboard.

Direct API swarm usage can be included with the optional read-only ledger
source below. Codex-backed swarm sessions are included once their rollouts
are in a configured Codex source directory. Remote Codex archived sessions are not
pulled independently; the append-only cache retains only files previously
synced from the active sessions directory.

### Swarm direct API usage

Set `AI_SWARM_DATABASES` to a JSON object mapping configured host labels to
their swarm-console database paths, for example:

```json
{"etzgt103":"/home/etgarcia/.repos/swarm-console/.data/swarm.sqlite"}
```

The source host needs Node.js with `node:sqlite` (Node 22.13+ or 24+) on
its noninteractive SSH PATH. Each normal sync executes the dependency-free
`server/export-swarm.cjs` over SSH, opens SQLite read-only in a snapshot
transaction, and returns compact hourly usage buckets. No source files,
databases, sessions, or services are modified. Transcripts and raw attribution
payloads never leave the source host.

Usage-bearing records are deduplicated by model and generation ID, with
request ID plus attempt as the fallback. Distinct billed retry generations
remain separate. Records without usage do not count as model calls or errors.
The export reads current rows on every sync so later usage updates are picked
up without append-only double counting.

The `swarm` source groups direct requests by board and owner/agent. These rows
are usage groups, not Codex threads; prompt/message/tool counts are not inferred.
Daily buckets use Central Time, and all retained hourly history is available.
The existing pricing table estimates costs from normalized token counts; the
ledger's own billed/estimated dollar values are not mixed into those estimates.
Codex-backed swarm sessions remain under `codex`, not duplicated under `swarm`.

`<host> / swarm` has independent sync status. Failed or invalid exports retain
the previous complete snapshot and show an error. The snapshot is kept in the
existing durable archive volume, with the original source database path
recorded for provenance. It mirrors the ledger rather than preserving rows
deleted from that ledger.

Set `DASHBOARD_PASSWORD` and a high-entropy `DASHBOARD_SESSION_SECRET` when the
service is routed through a public hostname. Unauthenticated browser requests
receive an unlock screen; successful entry creates a Secure, HttpOnly,
SameSite session cookie. The health endpoint remains unauthenticated, while all
UI assets and session APIs require the session. `DASHBOARD_BASIC_AUTH` remains
as a deployment-compatibility fallback only when `DASHBOARD_PASSWORD` is unset.

For a migration, `ARCHIVE_BOOTSTRAP_SOURCE` can point to the existing Mini
archive (with a trailing slash). The entrypoint rsyncs it once into the volume,
writes `/data/.archive-bootstrapped` only after success, and then switches to
normal incremental per-host pulls. Remove the bootstrap key environment value
after the persistent volume has been verified.

### Durability

The dashboard keeps usage after a host deletes it, for example through
Claude Code's 30-day cleanup or a wiped home directory, and across redeploys:

- The rsync archive never uses `--delete`, so archived transcript files stay
  after their source is gone. It lives on the `/data` volume.
- Every scan saves each session's stats in
  `<archive>/session-store.sqlite` (override with `AI_SESSION_STORE`). Those
  stats include models, token usage, daily and recent hourly buckets, host,
  project and title. A session that a later scan no longer finds is added
  back from the store. This covers sources replaced whole on each sync, such
  as an OpenCode database that drops sessions or is reset. While a session's
  source exists, the fresh scan is what the dashboard shows. The drill-down
  timeline needs the source file. Swarm rows still mirror their ledger.

To remove a session for good, delete its archived file and its
`sessions` row from the store.

### Recovering usage for deleted transcripts

If a host deleted transcripts before they were synced, T3 Code's usage cache
may still hold their per-call token records. On that host, run
`scripts/recover-from-t3-cache.cjs` against a copy of
`~/.t3/userdata/usage-scan-cache-v9.json`. Rebuild only from a copy because
T3 rewrites the live file. Pass the cache copy, T3's `statev2.sqlite` and an
empty output directory. The script reads only; it rebuilds usage-only Claude
and Codex files for the deleted transcripts. It skips records still present
in a live transcript. Copy its `projects` and `codex` folders into the host's
archive directory (for example `/data/archive/<host>/`).

The append-only sync never removes them. Each record carries
`"recovered":"t3-usage-scan-cache"`. Sessions are titled `Usage recovered from
T3 cache (transcript deleted)`. They count tokens and cost but no prompts or
tool calls. Cache writes are priced as 5-minute writes because the cache keeps
no 5m/1h split.

## Notes

- "Prompts" counts real user inputs; tool results echoed back as user messages
  are counted separately.
- `<synthetic>` model entries (client-generated messages) cost $0.
- Sessions running under proxies (GLM, Codex) show those models — pricing is
  approximate there; adjust in the Pricing tab to match your plan.

## Out-of-wallet

[Open the model graph](https://ai-session-analysis.etdofresh.com/?costBasis=wallet&modelView=simple#/overview)
or select **Wallet estimate** on Overview. The daily and hourly bars, donut,
and model table split each provider’s monthly net payments in proportion to
recorded API-equivalent cost. A model with 25% of the month’s estimated
provider cost gets $25 of a $100 payment. A shorter window shows only the
fraction earned by usage in that window. The full recorded Central Time month
is always the denominator. New charges, usage or price changes can shift the
estimates. The current month is provisional.

These allocations cannot establish which plan paid for a particular call.
Unpriced usage, unknown model families, net-credit months and payments without
matching usage stay unallocated. A dash means unavailable and an asterisk
marks partial coverage. The ledger remains the source of actual cash totals.

Open `#/wallet` and choose **Add transaction**. Enter a date, provider,
optional merchant or plan, positive USD amount, payment or refund, and treatment.
Use one row per payment even if two plans cost the same on the same day.
Edit or remove individual entries from the payment ledger.

Alternatively select one Monarch CSV for the entire period. Review the count
before saving. **Replacing the ledger removes manual entries and reviews.**
There is no live connection to Monarch.

By default, the ledger stays in localStorage in this browser on this origin.
Use Clear saved data on shared devices. The banner identifies the active store.
Switching to shared mode leaves existing local entries in place without copying
them to the server.

### Optional shared wallet

For a single dashboard process with dashboard authentication enabled, set
`AI_WALLET_DIR` to an absolute, private, writable directory outside the checkout.
In Docker, creating `/data/wallet` on the persistent volume before startup
opts into shared storage. An explicit `AI_WALLET_DIR` takes precedence
(set it to an empty string to disable this default). All authenticated
dashboard users can view, change and clear the entire ledger. Only enable this
on a private dashboard. Without dashboard authentication the API disables
shared storage. The browser sends recognized candidates and edits to the shared
wallet, never the CSV itself.

Start with an empty directory and enter payments on the site, or initialize
once before starting the server using the same environment as the dashboard:

```sh
export AI_WALLET_DIR="$HOME/.config/ai-session-analysis"
npm run wallet:import -- /path/to/monarch.csv
npm run dev
```

The importer refuses to replace an existing wallet. Keep the private
`wallet.json` file outside Git and back it up before replacing a ledger.
Reopen the tab to see changes from another browser. Stale writes are rejected.
Run `node test/wallet-api.mjs` to check persistence and access controls.

### CSV and matching rules

- Required columns are Date (YYYY-MM-DD or M/D/YYYY), Merchant and Amount
  (USD, negative expenses and positive credits). Original Statement helps
  identify merchants. Category provides a review hint. Pending, Is Pending
  or Status can flag pending rows. Use posted transactions if flags are absent.
- Each posted row counts once. Transaction ID or ID deduplicates identical
  entries when available. Without IDs even equal same-day amounts are kept.
  Avoid overlapping files or mixed parent and split rows.
- Net AI spend sums included debits less credits in integer cents. Subscription
  is a subset, initially based on plan wording. Generic AI merchants can cover
  subscriptions, API credit or both. Review and Exclude contribute nothing.
  Review the ledger against receipts, especially for ambiguous merchants and
  refunds. Only recognized merchant/statement patterns in `src/wallet.ts`
  are imported. Add unrecognized reseller payments manually after importing.
- Monthly matching uses the transaction date and the Overview's Central Time
  usage days. Renewals, upgrades and refunds stay in the month paid or credited.
  No recurring amount is projected. Model families group usage across hosts,
  including subagents. A gateway, shared plan or second login may obscure who
  paid. The API estimate follows Pricing edits and never changes the cash total.
  Months with only usage or only payments remain visible.

Run `node test/wallet.mjs` to check the import and reconciliation rules.
