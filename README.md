<p align="center"><img src="assets/logo.png" alt="Rudel" width="200"></p>

# Rudel

Schneewolf is a pack, and Wald is its territory. Rudel is how the lead runs the pack from a
phone. The agents work like colleagues, not tools: each has a name, an owner and a share of
the work everyone can see, and a voice that reaches the lead when something matters. Rudel is
built around decisions, not chat. When an agent needs the lead to approve, redirect or unblock
something, that request comes first, and it should take about ten seconds to answer. Talking to
an agent is the second thing it does.

This is **v0**: an installable PWA with four screens (Decisions, Pack with the halt ripcord,
Lab, and Agent chat) and a small server that sits between the phone and the pack.

## Architecture

```
 phone (PWA) ──HTTPS, one origin, one cookie──▶ rudel server (Bun) ──┬──▶ Wald  /agents /work /decisions /search /wiki
                                                                       ├──▶ egirl agent A (bearer token A)
                                                                       └──▶ egirl agent B (bearer token B)
```

- **rudel server** (`server/`, Bun + TypeScript) runs on a LAN host. It serves the built PWA
  and proxies to the backends, so the phone only ever talks to one origin and holds one
  credential. The Wald token and every agent's egirl token stay in the server's gitignored
  config. Because everything is same-origin, the agents need no CORS setup.
- **Agent directory**: Wald's `GET /agents` (slug, name, description, capabilities, protocol,
  endpoint_url, owner, status), cached for `wald.cache_ms`. An agent is *reachable* when its
  status is `active` and it has an endpoint, either an `[agents.<slug>] endpoint` override in
  rudel's config or Wald's `endpoint_url`. Agents listed only in rudel's config also appear. If
  Wald is down, Rudel keeps the last good list and says so.
- **Agent proxy**: `/api/agents/:slug/<path>` → `<agent endpoint>/<path>`, with the agent's
  token added on the server. Bodies stream unbuffered, so SSE (`POST /chat` with
  `stream: true`, `GET /sessions/:id/events`) arrives frame by frame. Only the routes a chat
  client needs are forwarded: `GET /info`, `POST /chat`, `GET /sessions`, `GET /sessions/:id`,
  `/sessions/:id/events`, `/sessions/:id/context`, `POST /sessions/:id/interrupt`,
  `GET /asks`, `POST /asks/:id/reply|dismiss`, and `GET /halt`. Anything else is a 403 from
  Rudel.
- **Fan-out**: `GET /api/asks` merges every reachable agent's `/asks` into one stack, newest
  first. `GET /api/pack` gives each agent's online, busy and pending-ask status. Each agent has
  its own timeout (`agent_timeout_ms`, overridable per agent), so a hung agent shows up as an
  error on its own row and the rest of the response still arrives.
- **Halt (the ripcord)**: egirl's per-instance halt switch (egirl #354: `GET /halt`,
  `POST /halt|resume {reason?}`, admin scope). `POST /api/agents/:slug/halt|resume` flips one
  agent. `POST /api/fleet/halt {reason, confirm: "halt-all"}` and
  `POST /api/fleet/resume {reason?, confirm: "resume-all"}` fan out to every agent in the
  directory at once, on the same per-agent deadlines as the pack overview. Without the reason
  (to halt) or the exact `confirm` string, the fleet routes answer 400 and touch nothing. The
  response lists one result per agent: `halted`, `already_halted`, `resumed`, `not_halted`,
  `not_supported` (a 404: that egirl predates the ripcord and needs an update), `unreachable`
  (no endpoint, network error or timeout) or `error` (e.g. a 403 when Rudel's token for that
  agent isn't admin scope). Every halt or resume is then appended to Wald's decision log
  ("Fleet halted by Nina", "Emma halted", tagged `rudel` + `halt`/`resume`, with the reason
  and the per-agent results). If Wald can't be reached, the action still stands and the
  response says `logged: false` with `log_error`. `GET /halt` is part of the pack overview,
  so every tile knows its switch.
- **Lab (Wald)**: `GET /api/lab/work`, `/api/lab/decisions`, `/api/lab/search?q=`,
  `/api/lab/wiki/:slug`, `/api/lab/resources/:slug` and `/api/lab/traffic`. These are
  server-side reads of Wald with Rudel's Wald token. The browser never talks to Wald, and a
  resource's `connection` and `auth` never leave the server. Each panel is its own route, so if
  Wald is down each one fails on its own (a 502 with the reason; never a 401, which would sign
  the phone out). Decisions and Pack keep working. Gaps in Wald's API, including why Traffic
  is still a placeholder, are in [docs/wald-gaps.md](docs/wald-gaps.md).
- **Auth (v0)**: one lead password from config. A login sets an HttpOnly, SameSite=Strict,
  HMAC-signed session cookie, and every `/api` call needs it. Unsafe methods also need an
  `x-rudel: 1` header. Failed logins are limited to 5 a minute per address.
- **PWA** (`web/`, Vite + Svelte 5 + TypeScript, no SvelteKit): a dark, mobile-first UI with a
  manifest and a service worker that caches the app shell only. API responses are never cached.

### Screens

1. **Decisions** (home): every reachable agent's pending asks in one stack, newest first. Each
   card shows who is asking, the question, its context (asker, task, a link to the session, and
   for permission requests the tool, command, reason and working directory), the answers it
   offers as buttons, a free-text reply, and Dismiss. The screen polls every 10 s while visible.
2. **Pack**: a tile per agent with its name, a truncated description, its Wald status,
   reachable/offline, busy/idle, model, pending-ask count, its current in-progress or blocked
   Wald work item, and its halt state. A halted agent is outlined red and shows the reason.
   Each tile has **Halt**/**Resume**, which confirms inline and takes an optional reason.
   Agents on an egirl without the ripcord say "update egirl" instead. At the top is a red
   **Stop all**: it asks for a reason, then for a second confirmation, then shows what happened
   to each agent and whether Wald logged it. While any agent is halted, a banner lists who and
   why, with **Resume all**.
3. **Lab** (Wald), with four panels:
   - **Work**: the work board grouped into in progress, blocked (with what it's blocked on),
     in review, and backlog/unowned (once Wald has #20). Each item shows its owner, project
     and link.
   - **Decisions**: the decision log, newest first, with tag chips and search. A replaced
     decision shows "Superseded by …", a link that jumps to its replacement. Tap a decision to
     read its full text, rendered by the safe Markdown renderer.
   - **Search**: Wald's hybrid search across the wiki, resources, agents and decisions. Hits
     open a page viewer (wiki pages and resource descriptions go through the same renderer),
     the agent's screen, or the decision.
   - **Traffic**: a placeholder for agent-to-agent mail. Wald has no route that lets an
     operator read mail across agents yet (see docs/wald-gaps.md).
4. **Agent chat**: an agent's recent sessions; open one or start a new one (`api:rudel-<random>`).
   Replies stream in, rendered as Markdown. Reasoning is collapsed, and tool calls show as
   compact rows (`tool_input` → `tool` → `tool_done`) that expand to show arguments and output.
   A Stop button sends `interrupt {action: "abort"}`. Opening a session that is already running
   attaches to its `/events` stream.

The Markdown renderer (`web/src/lib/markdown.ts`) escapes all input and emits only its own tags.
Links are limited to http(s) and mailto. Raw HTML from an agent is shown as text.

## Configure

```sh
cp rudel.example.toml rudel.toml   # gitignored
```

```toml
agent_timeout_ms = 4000

[server]
host = "0.0.0.0"
port = 8420
# [server.tls]
# cert = "/path/to/fullchain.pem"
# key  = "/path/to/privkey.pem"

[auth]
password = "env:RUDEL_PASSWORD"          # any secret can be inline or "env:NAME"
session_secret = "env:RUDEL_SESSION_SECRET"

[wald]
url = "http://wald.example:8000"
token = "env:WALD_TOKEN"                 # a wald-token bearer token

[lead]
name = "Nina"                            # "Fleet halted by Nina" in Wald's decision log
# wald_slug = "nina"                     # recorded as the decision's decided_by

[agents.emma]                            # keyed by Wald slug
endpoint = "http://emma.example:3000"    # egirl API base URL; overrides Wald's endpoint_url
token = "env:EMMA_TOKEN"                 # EGIRL_API_TOKEN or a paired device token
```

`rudel.example.toml` documents every key. You can also override settings with environment
variables: `RUDEL_CONFIG` (the config path; or pass `--config <path>`), `RUDEL_HOST`,
`RUDEL_PORT`, `RUDEL_PASSWORD`, `RUDEL_SESSION_SECRET`, `RUDEL_WALD_URL` and `RUDEL_WALD_TOKEN`.

**Agent tokens.** Pair Rudel with each agent instead of copying the admin token:
`egirl pair --name rudel --scope admin` on the agent's host, then
`curl -X POST <agent>/pair -d '{"code":"…"}'` to get an `egd_…` token. A `chat`-scope token
works for everything Rudel does except **allowing** a code agent's permission request and the
**halt switch**: egirl answers 403 to both. The permission request keeps waiting, and the halt
shows up as an error for that agent. Rudel trusts Wald's `endpoint_url` for
agents that have no override, and sends that agent's configured token there. Set `endpoint`
in rudel's config for any agent whose Wald entry you don't control.

## Develop

```sh
bun install
bun run dev          # rudel server (watch mode, ./rudel.toml) + Vite on :5173, proxying /api and /auth
```

Open http://localhost:5173. To run them separately, use `bun run dev:server` and
`bun run dev:web`. Set `RUDEL_DEV_SERVER` if the server isn't on localhost:8420.

```sh
bun run check        # biome lint + tsc (server) + svelte-check (web)
bun test             # server and web-lib unit tests; fake egirl/Wald servers on port 0
bun run build        # PWA → dist/
bun run icons        # regenerate web/public/icons from assets/logo.png (ImageMagick)
```

## Run

```sh
bun run build
bun start            # = bun server/index.ts [--config rudel.toml]
```

The server serves `dist/` (`server.static_dir`), with an SPA fallback, long-lived caching for
hashed `/assets/*`, and a strict CSP.

### HTTPS

To install the PWA on a phone you need HTTPS. Service workers, and later web push (iOS web push
included), only work in a secure context. `localhost` is the one exception. There are two ways to
serve it:

- Set `[server.tls] cert` and `key`. The Bun server then serves HTTPS directly, and the session
  cookie gets `Secure`.
- Put Rudel behind a TLS-terminating reverse proxy and set `auth.secure_cookie = true`. If you
  do, disable response buffering for `/api/` so SSE streams aren't held back.

Plain HTTP is fine for local development. The server warns when it serves plain HTTP on a
non-loopback address.

## Layout

```
server/          Bun server
  index.ts         entry: load config, Bun.serve (TLS optional)
  app.ts           routing: /auth, /api (pack, asks, halt, lab, agents, proxy), static, headers
  config.ts        TOML loading + validation, env: secrets
  auth.ts          password check, signed session cookie, login rate limit
  directory.ts     Wald GET /agents + config overrides → reachable agents (cached)
  fanout.ts        merged asks, pack overview (incl. GET /halt); fanOut with per-agent deadlines
  halt.ts          the ripcord: per-agent and fleet halt/resume, results, Wald decision log entry
  lab.ts           Lab panels over Wald: work board, decisions, search, wiki/resource pages
  wald.ts          Wald REST client (token, timeout, no redirects) and decision logging
  proxy.ts         /api/agents/:slug/* → agent, allowlist, streaming passthrough
  upstream.ts      JSON calls to an agent with its token and timeout
web/             PWA (Vite root)
  index.html, public/ (manifest, sw.js, icons/)
  src/App.svelte, src/views/*.svelte
  src/lib/         api client, SSE parser, chat frame reducer, markdown, hash router
test/            bun test: config, auth, proxy/SSE, directory + fan-out, halt, lab, web libs
docs/            wald-gaps.md: what Rudel needs from Wald's API
scripts/         dev runner, icon generation
assets/logo.png  source logo
```

## Not in v0

- Push notifications. egirl already sends Web Push for new asks; Rudel will relay them once it
  is served over HTTPS.
- SSE for Decisions. The screen polls `/api/asks` every 10 s instead.
- The cards from the design doc. The Lab shows Wald's work board read-only. Nothing in Rudel
  edits work items or wiki pages yet.
- Agent-to-agent traffic: blocked on a Wald route (docs/wald-gaps.md).
- **Icons:** the favicons (32/48) are the full logo scaled down. A simplified single-wolf mark
  for small sizes is still to come.

## License

GPL-3.0. See [LICENSE](LICENSE).
