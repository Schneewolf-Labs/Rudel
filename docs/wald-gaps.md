# What Rudel needs from Wald

Rudel's Lab screen and halt log use Wald's REST API server-side with Rudel's Wald token
(`server/wald.ts`). This page lists what that API doesn't offer yet, as proposals for Wald.
None of them blocks Rudel today. Each says what Rudel does in the meantime.

Read against Wald `main` at 4961196 (#18 ops API, #19 `/ui/ops`), with #20 (backlog) open.

## 1. An operator feed of agent-to-agent mail (needed for Lab → Traffic)

**Gap.** Nothing lists mailbox messages across agents. With a token, `GET /agents/{slug}/inbox`
answers 403 unless the token *is* that agent, and `GET /agents/threads/{id}` answers 404 unless
the token's agent took part in the thread (`wald/api/agents.py`). Grants (`services/authz.py`)
only cover `wiki` and `resource`, so no grant can widen either one. Without a token, and with
auth off, every inbox is readable. Rudel doesn't rely on that: it would stop working the day
auth is turned on, and it would mean dropping Rudel's identity on purpose. So the Traffic panel
is a placeholder (`GET /api/lab/traffic` → `{available: false, reason}`).

**Proposal.**

- **Who may call it:** a new grant pillar `mail`, action `read`, with the selector being an agent
  slug or `*`: `mail:read:*` for the lead's operator token (the one Rudel uses), and
  `mail:read:emma` for something narrower. With `WALD_ENFORCE_AUTHZ` off it behaves like every
  other grant (`ALLOW_ALL`). The agent-owns-its-inbox rule stays as it is for everyone else.
- **Read-only:** listing must not change `status` (no mark-as-read) and must not
  `touch_last_seen`. Watching the mail must not change it.
- **Route:** `GET /messages`

  | Query | Meaning |
  |-------|---------|
  | `limit` | 1–200, default 50 |
  | `cursor` | opaque, from the previous page's `next_cursor` |
  | `agent` | only messages from or to this slug |
  | `role` | `request`, `response`, … |
  | `since` | ISO timestamp; only newer messages (for polling) |

  The response is newest first, ordered by `(created_at desc, id desc)`. The cursor encodes
  the last `(created_at, id)`, so paging stays stable while new mail arrives:

  ```json
  {
    "messages": [
      {
        "id": "…", "thread_id": "…",
        "from_agent": "emma", "to_agent": "lyra",
        "role": "request", "status": "unread",
        "content": "Status check: what are you on?",
        "created_at": "2026-12-17T14:00:00Z",
        "thread_size": 3
      }
    ],
    "next_cursor": "…"
  }
  ```

  This is `AgentMessageOut` plus `thread_size`, so the feed can show "3 in thread" without an
  N+1 request.
- **Threads:** let `GET /agents/threads/{id}` also answer for a `mail:read` holder whose
  selector covers one of the thread's participants. The response shape doesn't change.

Once this exists, Rudel only needs a server route (`/api/lab/traffic` over `GET /messages`) and
the feed UI: from → to, role, first lines, and tap for the whole thread.

## 2. Search hits name their source by id, but pages are fetched by slug

**Gap.** `GET /search` returns `SearchHit {source_type, source_id, title, snippet, score}`,
while `GET /wiki/{slug}` and `GET /resources/{slug}` take slugs and nothing takes an id.
Wald's own `/ui/search` resolves ids with a DB query. A REST client has no such query.

**What Rudel does meanwhile.** For wiki and resource hits it lists `GET /wiki` and
`GET /resources` and maps id → slug, cached for a minute. `GET /wiki` returns every page's
full content, so this costs more than it should as the wiki grows. Agent hits resolve through
the directory, and decision hits by id.

**Proposal.** Add `slug: str | None` to `SearchHit` (the wiki page, resource or agent slug;
`None` for decisions), and `space` for wiki hits. Alternatively, a `?fields=id,slug` (summary)
mode on the `GET /wiki` and `GET /resources` lists would also do.

## 3. The decision log can't be paged, searched, or followed forward

**Gap.** `GET /decisions` takes `limit` (max 200), `tag` and `decided_by`. It has no
cursor/offset, no text query, and `DecisionOut` carries `supersedes_id` but not the reverse
link.

**What Rudel does meanwhile.** It reads the newest 200 and filters by tag and text on the
phone. "Superseded by …" is computed within those 200, and the UI says when the window is full.

**Proposal.**
- `before=<cursor>` (same `(created_at, id)` cursor as above) and `next_cursor` in the response.
  As a body change that means `{decisions, next_cursor}`, so it would need a new version or a
  `Link` header.
- `q=`: full-text search over title and decision (the same tsvector the hybrid search uses).
- `superseded_by_id: uuid | None` on `DecisionOut`.

## 4. Backlog (#20)

Nothing more to ask. Rudel already reads `GET /work?status=backlog` and shows unowned items in a
Backlog group. Against a Wald without #20 that call is a 422, which Rudel reads as "no backlog
here" and says so on the Work panel. `owner: null` is handled.

## 5. Optional: a fleet halt Wald holds

egirl's halt (#354) is per instance, and its `source` field leaves room for a fleet-wide
source. Rudel's **Stop all** reaches only the agents it has an endpoint for. Today that's
mostly the ones in `rudel.toml`, because few agents publish `endpoint_url` in Wald. A halt flag
in Wald (`GET/PUT /fleet/halt {halted, reason, by, at}`, written by an operator token and polled
by each egirl as `source: "wald"`) would also stop agents Rudel can't reach, including ones on a
laptop. That needs work in egirl too, so it's listed here only for when it comes up. Until
then, Rudel records each halt in the decision log, and the per-agent results show who it
couldn't reach.
