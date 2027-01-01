# dsh-agent-guard-lite

A lightweight triage guard and human-first work queue plugin for **DeepSeek Harness (DSH)**.

> Community plugin: this project is independently maintained and is not affiliated with, endorsed by, or sponsored by DeepSeek or any other vendor.

It adds three things to a DSH host:

1. **Triage rules (Fast Path + Slow Path)** — deterministic keyword rules plus model semantic review.
2. **Work queue panel (board)** — a queue ordered so the items that need a person come first, exposed as a model tool, a slash command, HTTP routes, and a browser strip above the chat input.
3. **Stop memory** — requests the user has explicitly stopped are refused when they come back unchanged.

## Safety default: observe-only

By default the plugin runs in `mode: observe`:

- When the model submits `accept` in `observe` mode, the ticket is only marked `would_accept` ("本来会接" / "Would accept"). It never enters the `accepted` review queue.
- Switching to `auto` mode changes that state transition to `accepted` (awaiting human review). **Even in `auto` mode, this plugin never executes commands, edits files, spawns agents, or calls external services on its own.** It is a triage ledger and review queue, not an autonomous task runner. A ticket only reaches `done` when a person explicitly runs `verify` (via `/superagent verify <id>` or the panel button).
- Silence is never treated as consent: a ticket starts in `evaluating` and only moves state when `verdict` or a human action is called.

Why not switch off `observe` right away? Run it in `observe` first on real traffic to audit keyword noise and model verdict quality. If you enable `auto` immediately, low-quality rules can flood the human review queue with irrelevant items. Switching modes is reversible at any time via the panel mode button or `/superagent mode observe`.

## How triage works (what "Slow Path" actually means)

This plugin **does not contain an LLM client** and does not call any model API over HTTP itself. It has no API-key or model-endpoint settings.

- **Fast Path (program rules):** `fastPathMatches` performs deterministic, case-insensitive substring matching on the whitespace-normalized `title + "\n" + body` text using each enabled rule's `keywords`. It only reports keyword hits; it never auto-accepts a ticket by itself.
- **Slow Path (host model semantics):**
  1. The host model calls the `superagent` tool with `action: "triage"`, `title`, `body`, and optional `source`.
  2. The plugin checks stop memory. If the normalized request exactly matches a stopped entry, it returns `ok: false` and **does not create a ticket**.
  3. Otherwise it creates an `evaluating` ticket (scoped to the caller's session id) and returns `fastPath` hits, the active `rules` (each with its natural-language `condition`), and the current `mode`.
  4. The host model reads those `condition` descriptions, applies its own semantic judgment, and calls `superagent` with `action: "verdict"`, `ticket_id`, `decision` (`accept` / `ignore` / `dropped`), and `reason`.
  5. The plugin records the verdict into the state machine and persists state. Because Slow Path relies on the model following tool instructions, prompt/model behavior is outside what unit tests can guarantee.

### Stop memory semantics (exact match, not fuzzy)

- Stops are stored **globally** across sessions; tickets are stored **per session**.
- Text is normalized by collapsing all whitespace runs to a single space, trimming, and lowercasing. A SHA-256 fingerprint (first 12 hex characters) is shown on the board.
- `triage` normalizes `title + "\n" + body`. A stop matches only if that entire normalized string equals the stopped normalized string.
  - Stopping `"fix login"` will block `title: "fix login"` (or `title: "Fix"`, `body: "login"`).
  - It will **not** block `title: "fix login"`, `body: "on mobile"` or a paraphrase. This is intentional: blocking paraphrases automatically would risk dropping legitimate follow-up work.
- Adding the same normalized stop twice is idempotent (returns the existing entry).
- A stop can be removed (`resume`) by stop id (`st-...`), 12-character fingerprint, or original request text.

### Board ordering

Tickets are ordered by `STATE_ORDER`:

1. `accepted` (awaiting human review — only reachable in `auto` mode)
2. `evaluating`
3. `would_accept` (observe-mode accept)
4. `stopped` (reserved label in `STATE_LABELS`; current operations never assign it to tickets)
5. `ignored`
6. `dropped`
7. `done`

Ties are broken by `createdAt` ascending (longest-waiting first); unknown states sort after all known states. The `pending` counter is `accepted + evaluating + would_accept`.

## Host compatibility and dependencies

Declared metadata in `package.json` (kept from the source package) marks DSH release `0.2.0-rc.2` as compatible under `dsh.compatibility.dshReleases`. **This release was verified with offline unit tests only (Node v24.24.0, `engines.node >= 20`); it has not been mounted into a running DSH instance during packaging.** DSH internals change across pre-releases, so check each integration point against your exact DSH version before deploying.

What the host must provide:

- **Cordis plugin lifecycle:** named exports `apply(ctx, config)`, `name` (`"dsh-agent-guard-lite"`), and `inject` (`["tools", "commands"]`).
- **Required Cordis services:**
  - `ctx.tools.register(...)` — model tool registration, using `defineTool` imported from `@deepseek-ai/dsh-tools`.
  - `ctx.commands.register(...)` — slash command registration, using `CommandDefinitionId` imported from `@deepseek-ai/dsh-commands/brand`.
  - Those two `@deepseek-ai/*` packages are **host-provided runtime imports**, not declared npm dependencies of this package. They must be resolvable from the directory where DSH loads the plugin; they are not needed to run `npm test`.
- **Optional Cordis service for panel HTTP routes:** `apply` calls `ctx.inject(["connection"], ...)`. If `c.get("connection")?.fetch?.register` is a function, it registers:
  - `GET /api/dsh-agent-guard-lite/board?session=<id>`
  - `POST /api/dsh-agent-guard-lite/action` (JSON body `{ sessionId, action, ... }`, where `action` is `verify`, `drop`, `ignore`, `stop`, `resume`, or `mode`)

  These handlers expect the host `connection.fetch.register` contract (`methods`, `requestBody: "buffered"`, `fetch(request)` returning a `Response` via `Response.json`). Authentication is delegated to the host's `/api` connection/auth gate; this plugin adds no authentication layer of its own. If `connection` or `fetch.register` is unavailable, route registration is skipped and the tool and slash command continue to work without a panel backend.
- **Browser client (`lib/client.js`):**
  - Uses DSH's web module loader global `window.__ModuleLoader__.load({ id, factory })` and expects `factory(require)` to be able to `require("react")` from the host.
  - Uses client services `ctx.locale` (`register`) and `ctx.slots` (`inject` / `register`) on slot `"conversation.input.dock"`, declared via `package.json` `dsh.client` (`platform: "web"`, `immediately: true`, `inject: ["@deepseek-ai/dsh-client-locale", "@deepseek-ai/dsh-client-ui-conversation"]`).
  - Styles rely on host CSS custom properties prefixed with `--dsw-`. If your DSH version renamed slots, theme tokens, or loader globals, adapt `lib/client.js` accordingly.
- **Runtime baseline:** Node.js `>= 20` (uses `node:crypto`, `node:fs/promises`, `node:os`, `node:path`, and global `Response.json`, available in Node 20+).

## Installation

Exact plugin directory layouts and CLI commands differ across DSH pre-releases; consult your DSH version's plugin documentation. Back up any host config file before editing it. Two generic installation paths match the files shipped here:

### Option A: Cordis patch entry (`cordis.patch.yml`)

1. Place this package in a location where Node module resolution from the DSH host can load `lib/index.js` and its host imports (`@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-commands/brand`). If DSH resolves plugin package names from its own `node_modules`, link or copy the package folder there as `dsh-agent-guard-lite` (no `npm install` of third-party dependencies is required for the host imports themselves).
2. Merge the entry from `cordis.patch.yml` into your DSH Cordis patch configuration (or reference this package's `./cordis.patch.yml` through a bundle loader that supports `dsh.bundle.patch`):

   ```yaml
   - insert:
       - id: dsh-agent-guard-lite
         name: dsh-agent-guard-lite
         config:
           mode: observe
           rules: []
   ```

   When `name` is a package name rather than a relative path, Cordis/DSH resolves it through Node package resolution (entry `main: "lib/index.js"`). For manual local loading, you can also check whether your Cordis/DSH version accepts a relative file path in `name` and use that instead.

### Option B: DSH bundle manifest (`package.json` `dsh` section)

If your DSH version discovers plugin packages via the `dsh` manifest field in `package.json`:

- `dsh.bundle.patch` points to `./cordis.patch.yml` (host plugin insertion).
- `dsh.client` tells the DSH web client to load `./client` (exported as `./lib/client.js`) immediately on the `web` platform.

Restart or reload the DSH host/plugin runtime after installation. You can verify host registration by running `/superagent` in a session or calling the `superagent` tool with `action: "board"`.

## Configuration

Set these under `config` of the plugin row (see `cordis.patch.yml`):

| Field | Type | Default | Meaning |
|---|---|---|---|
| `mode` | `"observe" \| "auto"` | `"observe"` | Initial mode used **only when no valid persisted mode exists** in `state.json`. Once state is saved, the persisted mode (including changes made from the panel or `/superagent mode`) takes precedence on restart. Invalid values fall back to `"observe"`. |
| `rules` | array | `[]` | Seed triage rules: `{ id?, name, condition, keywords?, enabled? }`. Rules missing `id` get `cfg-1`, `cfg-2`, …; `enabled` defaults to `true`. On startup, seed rules are appended only if their `id` is not already present in saved rules. `keywords` feed Fast Path; `condition` is passed to the model for Slow Path. |
| `stateDir` | string | unset | Directory where `state.json` is stored. When unset, the file goes to `$DSH_HOME/data/dsh-agent-guard-lite/state.json` (or `data/dsh-agent-guard-lite/state.json` under the OS temp directory if `DSH_HOME` is not set). |

Runtime rules added later via the `superagent` tool (`action: "rules"`, `op: "add"`) or `/superagent rule add` are saved in `state.json` with `source: "runtime"`.

Persistence uses serialized, atomic writes (write temp file then rename). If writing fails, a warning is logged and the in-memory state continues to serve tools, commands, and routes.

## Usage

### Model tool: `superagent`

| `action` | Parameters | Behavior |
|---|---|---|
| `triage` | `title`, `body?`, `source?` | Checks stop memory, creates an `evaluating` ticket for the current session, returns Fast Path hits and rules. |
| `verdict` | `ticket_id`, `decision` (`accept`/`ignore`/`dropped`), `reason?`, `rule_id?`, `silent?` | Records the model's verdict. `silent` is stored as ticket metadata only; it does not by itself mute host notifications. |
| `stop` | `request`, `reason?` | Adds a global stop-memory entry (idempotent on normalized text). Note: tool `stop` keys off `request` alone, so to block a multi-line `title + body` triage, include the full text. |
| `resume` | `stop_id?` (id or fingerprint) and/or `request` (original text) | Removes a matching stop entry. |
| `board` | — | Returns the rendered board text plus structured `board` in `data`. |
| `rules` | `op` (`list`/`add`/`remove`/`toggle`), `rule_id?`, `name?`, `condition?`, `keywords?` | Manages runtime triage rules. |

### Slash command: `/superagent`

- `/superagent` or `/superagent board` — show the work queue board.
- `/superagent mode` — show current mode; `/superagent mode observe|auto` — switch mode.
- `/superagent verify <ticketId>` (or `accept`) — mark verified (`done`); `drop <ticketId>` — `dropped`; `ignore <ticketId>` — `ignored`.
- `/superagent stop <request text>` — add to stop memory.
- `/superagent resume <stop id, fingerprint, or original text>` — remove from stop memory.
- `/superagent rules` — list rules; `/superagent rule add <name> :: <condition>` — add a rule; `/superagent rule remove <ruleId>` / `rule toggle <ruleId>` — remove or toggle.
- `/superagent help` — usage text.

## Testing

Requirements: Node.js `>= 20` (tested with Node `v24.24.0`). There is **no third-party test framework** and **no npm install step** needed.

```sh
npm test
```

This runs `node --test test/*.test.mjs`. Node 20+ natively expands the `test/*.test.mjs` glob for `--test`.

What is covered offline (zero external network requests, zero writes outside the OS temp directory during tests):

- `test/core.test.mjs` — original 7 unit tests for observe-only accept, auto-queue accept, stop memory block/resume, Fast Path keywords and rule toggling, board ordering, human verify/drop, and command parsing.
- `test/safety.test.mjs` — default observe-only behavior with a throwing `fetch` spy proving zero network calls, `auto` mode still requiring human `verify`, stop normalization/idempotency/resume by fingerprint or id or text and paraphrase non-matching boundary, whitespace keyword edge cases, invalid verdict/mode/action immutability, unknown-state sort order, and config rule seeding.
- `test/client.test.mjs` — `lib/client.js` module registration with mocked React, `locale`, and `slots` services, dictionary key parity, rendering of board and error states, and button `fetch` calls intercepted by a stubbed global `fetch` (never touching a socket) to verify same-origin route paths match `lib/index.js`.
- `test/hygiene.test.mjs` — checks UTF-8 without BOM, zero CR bytes, absence of local drive-letter paths and internal terms, no `node_modules` or `__pycache__` directories, package metadata, and CI file presence.

What is **not** verified by these tests (not run for this staging build):

- Mounting into a live DSH/Cordis host process (any version, including `0.2.0-rc.2`).
- Compatibility of `defineTool` parameter/output schemas and `CommandDefinitionId` branding with a specific installed `@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-commands` build.
- Real `connection.fetch.register` routing and host authentication behavior.
- Real browser rendering against DSH's production React instance, CSS tokens, and `conversation.input.dock` slot API.
- Semantic triage accuracy of a real model (model calls are not mocked inside `lib/` because `lib/` never calls a model API directly).

## Continuous integration

The GitHub Actions workflow lives at `ci/test.yml` (Node `20` and `22` on `ubuntu-latest`, running `npm test`). It is intentionally not placed in `.github/workflows/` by default. To enable GitHub Actions CI on your repository, copy it:

```sh
mkdir -p .github/workflows
cp ci/test.yml .github/workflows/test.yml
```

## License

MIT — Copyright (c) 2027 kimfirefly. See `LICENSE`.
