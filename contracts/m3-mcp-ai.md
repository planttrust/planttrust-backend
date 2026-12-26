# Contract: m3-mcp-ai

**Owner:** Imesha · **Last updated:** 2026-12-16

M3 runs the PlantTrust assistant. It is an MCP server inside the backend: its tools call other
modules' service functions, never their tables. In Sprint 1 the assistant answers "which projects
are open?". In Sprint 2 it also answers questions about one project: its details, its funding and
its company's Trust Index. Scam detection (risk checks, scam reports, contract clauses) is built in
Sprint 3.

## Exported functions (for other modules)

Other modules import these only from `src/modules/m3-mcp-ai/m3.service.ts`.

### `scamService.riskCheck(projectId: string): Promise<RiskCheckResult>`

- **What it does:** scam / CBSL compliance risk for a project.
- **Called by:** M2 (before every escrow release)
- **Status:** stub (always `low`) until Sprint 3.
- **Returns:**

  ```ts
  type ScamRiskLevel = 'low' | 'medium' | 'high';

  interface RiskCheckResult {
    projectId: string;
    level: ScamRiskLevel;
    reasons: string[]; // empty when level is 'low'
  }
  ```

- **How M2 uses the level** (agreed in `contracts/m2-marketplace.md` 4.3): `high` blocks the
  release, `medium` goes ahead with the level written in the transition reason, `low` goes ahead.
- **Audit (Sprint 3):** when a check raises a `medium` or `high` flag, M3 saves a `RiskFlag` and
  anchors it as `SCAM_FLAG` (see below). A `low` result is not saved or anchored.

## HTTP routes (for the frontend)

Base path: `/api/mcp-ai`

| Method | Path      | Auth / role              | Request body  | Response                 |
| ------ | --------- | ------------------------ | ------------- | ------------------------ |
| GET    | `/health` | none                     | –             | `{ module, status }`     |
| POST   | `/rpc`    | `requireAuth` (any role) | JSON-RPC 2.0  | JSON-RPC 2.0 (see below) |
| POST   | `/chat`   | `requireAuth` (any role) | `ChatRequest` | `200` `ChatResponse`     |

Planned: `POST /scam/check` and `POST /scam/reports` (Sprint 3), `GET /chat/conversations` (Sprint 5).

### `POST /rpc`: the MCP server (JSON-RPC 2.0)

Follows [JSON-RPC 2.0](https://www.jsonrpc.org/specification) and the MCP `tools/list` and
`tools/call` methods. One request per call (no batches). The HTTP status is `200`, even for
JSON-RPC errors. Only two cases are plain HTTP errors: a missing login (`401`), and a body that is
not valid JSON, which the shared error handler answers with `400 INVALID_JSON` before the request
reaches M3.

**Request**

```ts
interface RpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: 'tools/list' | 'tools/call';
  params?: object;
}
```

**`tools/list`**: no params. Returns the tools the assistant can use (shortened to one here).

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "tools": [
      {
        "name": "list_open_projects",
        "description": "Lists plantation projects that are open for investment.",
        "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
      }
    ]
  }
}
```

**`tools/call`**: `params: { name: string, arguments?: object }`. Returns the tool's result.

```ts
interface ToolResult {
  content: { type: 'text'; text: string }[]; // a short, readable summary
  structuredContent?: unknown; // the same data as JSON (shape per tool, below)
  isError?: boolean; // true when the tool ran but failed
}
```

**Errors** (inside a `200` response, as `{ jsonrpc, id, error: { code, message, data? } }`):

| Code     | When                                                       |
| -------- | ---------------------------------------------------------- |
| `-32600` | Not a valid JSON-RPC 2.0 request (missing `jsonrpc`, `id`) |
| `-32601` | Unknown `method`                                           |
| `-32602` | Unknown tool name, or the `arguments` are invalid          |
| `-32603` | Unexpected server error                                    |

### MCP tools (Sprint 1)

#### `list_open_projects`

- **Arguments:** none.
- **Calls:** M2 `listingService.list()`, keeps only `status === 'open'`.
- **`structuredContent`:** `{ projects: Listing[] }`, the open listings exactly as M2 returns them
  (M2's `Listing` type, see `contracts/m2-marketplace.md` 2.1). M3 does not rename or drop
  fields, so new M2 fields (`district`, `crop`, `expectedReturn`, …) appear here automatically.
- **`text`:** one line per project, for example:

  ```text
  2 projects are open for investment:
  - Kandy Tea Plantation (Kandy): goal LKR 5,000,000, raised LKR 0
  - Galle Cinnamon (Galle): goal LKR 3,000,000, raised LKR 250,000
  ```

  or `"No projects are open for investment right now."` when the list is empty.

- **If M2 fails:** the result has `isError: true` and a short apology in `text`.

### MCP tools (Sprint 2)

**Status:** real (since 2026-12-22).

All three are read-only and take the same arguments. Anything else (a missing or non-uuid
`projectId`, extra fields) is `-32602`.

```ts
interface ProjectToolArgs {
  projectId: string; // uuid
}
```

**Who may see a project.** M4's `projectService.getById()` returns projects in any status, so every
tool checks this first, with the logged-in user from the token (never from the arguments):

| Project status       | Who gets an answer                                                   |
| -------------------- | -------------------------------------------------------------------- |
| `open`, `funded`     | every logged-in user (these are public in the marketplace)           |
| `draft`, `completed` | the company that owns it (`companyId` = user id), admins, regulators |

A project the user may not see gets exactly the same answer as one that doesn't exist:
`"I could not find that project."`, with the tool's field set to `null` and no `isError`.

#### `get_project`

- **Calls:** M4 `projectService.getById()`.
- **`structuredContent`:** `{ project: ProjectSummary | null }`, exactly as M4 returns it
  (`contracts/m4-geofencing.md`).
- **`text`:** for example:

  ```text
  Kandy Tea Plantation:
  - Location: Kandy, Kandy district
  - Crop: Tea
  - Funding goal: LKR 5,000,000
  - Expected return: 11%
  - Duration: 36 months
  - Status: open
  ```

#### `get_escrow_status`

- **Calls:** M4 `projectService.getById()` (who may see it), then M2 `listingService.getById()`.
- **`structuredContent`:** `{ escrow: ProjectEscrowStatus | null }`

  ```ts
  interface ProjectEscrowStatus {
    projectId: string;
    title: string;
    status: 'open' | 'funded';
    fundingGoal: number; // LKR
    fundedAmount: number; // LKR, M2's total of COMMITTED, LOCKED and RELEASED investments
    remainingAmount: number; // fundingGoal - fundedAmount, never below 0
    progressPct: number; // 0-100, whole number, rounded down
  }
  ```

- **Project totals only.** It never returns investors, single investments or their escrow states.
- `fundedAmount` is real since M2's Sprint 2 investing (PR #69): it counts committed, locked and
  released investments.
- A `draft` or `completed` project has no marketplace listing: `escrow` is `null` and the text says
  there is no funding information for it.

#### `get_trust_index`

- **Calls:** M4 `projectService.getById()` (who may see it, and the `companyId`), then M5
  `trustIndexService.get(companyId)`.
- **`structuredContent`:** `{ trustIndex: ProjectTrustIndex | null }`

  ```ts
  interface ProjectTrustIndex {
    projectId: string;
    companyId: string;
    calculated: boolean; // false while M5 has no real score
    score: number | null; // 0-100, null when not calculated
    updatedAt: string | null; // ISO date-time, null when not calculated
  }
  ```

- **Until Sprint 3, M5 returns a placeholder score of 50 for every company**, with empty
  `components`. M3 never shows that as a real score: empty `components` means
  `calculated: false`, and the text says the Trust Index has not been calculated yet.

Planned tools: `check_project_risk` (Sprint 3).

### `POST /chat`: the chatbot screen

```ts
interface ChatRequest {
  message: string; // 1–1000 chars, trimmed
  conversationId?: string; // a uuid from an earlier reply; omit to start a new conversation
}

interface ChatResponse {
  conversationId: string;
  reply: string; // the assistant's answer, plain text
  toolUsed: string | null; // the tool that answered, e.g. "get_project", or null if none was used
  data: unknown | null; // the tool's structuredContent, so the screen can show cards
}
```

What happens:

1. The body is validated (`400 VALIDATION_ERROR` if the message is empty or over 1000 characters,
   or `conversationId` is not a uuid).
2. If `conversationId` is given, it must belong to the logged-in user, otherwise `404 NOT_FOUND`
   (also for another user's conversation, so its id is never confirmed).
3. **Sprint 1:** the question is matched by whole words ("open", "project(s)", "invest…",
   "available", "listing(s)") to `list_open_projects`, which runs through the same code as
   `tools/call`. Anything else gets a short help reply, with `toolUsed: null` and `data: null`.
   **Sprint 2:** see "Choosing the tool" below. An AI model is added in Sprint 4.
4. If the tool fails (e.g. M2 is down), the reply is a short apology with `data: null`, still `200`.
5. The user message and the reply are saved in `ChatbotConversation` as
   `{ role, text, toolUsed?, projectId?, at }`. `projectId` (Sprint 2) is the project the reply was
   about, so a follow-up question can use it.

**Choosing the tool (Sprint 2).** Fixed rules, so every reply is the text of a tool result and
nothing is made up. The first matching row wins:

| The question                                                                                                   | Tool                 |
| -------------------------------------------------------------------------------------------------------------- | -------------------- |
| is about several projects ("projects", "listings") and names none, e.g. "which projects are open for funding?" | `list_open_projects` |
| mentions trust ("trust index", "trust score", "trustworthy")                                                   | `get_trust_index`    |
| mentions funding ("escrow", "funded", "funding", "raised")                                                     | `get_escrow_status`  |
| names a project, or refers back to the one this conversation was about ("tell me about it")                    | `get_project`        |
| uses another Sprint 1 word ("open", "invest…", "available")                                                    | `list_open_projects` |
| anything else                                                                                                  | none (help reply)    |

**Which project.** `get_trust_index`, `get_escrow_status` and `get_project` need one project:

1. The words of the question are compared with the title and location of M2's listings
   (`listingService.list()`, so only open and funded projects). Common words such as "project",
   "estate" or "land" don't count, and neither do question words (which, what, how, tell, about,
   show, details…) or the words the rules above use (open, invest…, available, projects, trust…,
   escrow, funding, raised, it, this, that). So "Which projects are open?" lists the projects even
   when a title has "open" in it, and "Open Field Tea" is matched by "field" and "tea".
2. If no project is named, the last project of this conversation is used. "it", "this" and "that"
   only point back when there is one; otherwise the question goes on to the next rules.
3. If there is none, or two projects match equally well, the reply asks which project is meant and
   lists up to 5 names, with `toolUsed: null` and `data: null`.

### Errors

All non-RPC errors use the shared shape `{ error: { code, message, details? } }`:
`400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 NOT_FOUND`.

## Database tables (owned by this module)

Defined in `prisma/schema/m3-mcp-ai.prisma`. Other modules never read them directly.
`projectId` and `userId` are plain strings with an index (no relation to M1 or M4).

| Model                 | Table                   | Main columns                                                                                                                | Used from |
| --------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------- |
| `ScamTypology`        | `scam_typologies`       | `code` (unique), `name`, `description`, `indicators` (text[]), `severity`, `source` (e.g. CBSL notice)                      | Sprint 1  |
| `ScamReport`          | `scam_reports`          | `projectId`, `reporterId`, `typologyId?`, `description`, `status`                                                           | Sprint 3  |
| `ContractClause`      | `contract_clauses`      | `projectId`, `clauseText`, `typologyId?`, `riskLevel`, `explanation`                                                        | Sprint 3  |
| `RiskFlag`            | `risk_flags`            | `projectId`, `level`, `reasons` (text[]), `source`, `status`, `anchorId?`, `clearedBy?`, `clearedAt?`                       | Sprint 3  |
| `ChatbotConversation` | `chatbot_conversations` | `userId`, `messages` (JSON: `{ role: 'user' \| 'assistant', text, toolUsed?, projectId?, at }[]`), `createdAt`, `updatedAt` | Sprint 1  |

Enums: `ScamRiskLevel` (`low`, `medium`, `high`), `ScamReportStatus` (`open`, `reviewing`,
`confirmed`, `dismissed`), `ScamFlagSource` (`auto`, `user_report`, `admin`), `ScamFlagStatus`
(`raised`, `cleared`).

All five tables are created in the Sprint 1 migration (`m3_scam_tables`) so the later sprints only
add logic. Sprint 2 needs no migration (`projectId` is inside the `messages` JSON). The seed adds the CBSL scam typologies (e.g. pyramid / Ponzi schemes, guaranteed
high returns, unlicensed deposit taking).

## Audit events (sent to M5)

Agreed in `contracts/m5-audit.md`. M3 sends only `SCAM_FLAG` (from Sprint 3):

```ts
auditService.anchor('SCAM_FLAG', riskFlagId, {
  projectId,
  status, // 'raised' | 'cleared'
  level, // 'low' | 'medium' | 'high'
  reasons, // string[]
  source, // 'auto' | 'user_report' | 'admin'
  flaggedAt, // ISO date-time
});
```

- Sent when a `medium` / `high` flag is raised, or an admin clears a flag. Not on `low` checks.
- Called after the flag is saved (never inside the database transaction). The `anchorId` is
  stored on the `RiskFlag`. A failed anchor is logged and does not undo the flag.
- Only M3 anchors `SCAM_FLAG`; M2 does not anchor it again.
- Chat messages are never anchored.

## Uses from other modules

| Module | Function                   | Why                                                  | Sprint |
| ------ | -------------------------- | ---------------------------------------------------- | ------ |
| M2     | `listingService.list()`    | `list_open_projects` tool, finding a project by name | 1, 2   |
| M2     | `listingService.getById()` | `get_escrow_status` tool                             | 2      |
| M4     | `projectService.getById()` | `get_project` tool, and who may see a project        | 2      |
| M4     | `projectService.getById()` | check a project exists (reports, risk checks)        | 3      |
| M5     | `auditService.anchor()`    | `SCAM_FLAG`                                          | 3      |
| M5     | `trustIndexService.get()`  | `get_trust_index` tool (placeholder until Sprint 3)  | 2      |

## Open questions (team to confirm)

1. **Login for `/chat`:** this contract requires login so conversations belong to a user. Should
   visitors who are not logged in be able to ask "which projects are open?" too?
2. **M2 (Thilina):** `get_escrow_status` reads the totals from `listingService.getById()`. Is that
   fine, or will M2 export its own function for a project's escrow status?
3. **M5 (Mirath):** M3 treats empty `components` as "Trust Index not calculated yet". Will a real
   score always have at least one component?

## Change log

- 2026-11-19: created from the Week 0 scaffold stubs.
- 2026-11-27: Sprint 1 contract: `POST /rpc` (JSON-RPC 2.0, `tools/list`, `tools/call`),
  `list_open_projects` tool, `POST /chat` request and response, the five M3 tables and enums,
  and the `SCAM_FLAG` payload agreed with M5.
- 2026-11-30: `POST /rpc` and `list_open_projects` are real. Invalid JSON is answered by the
  shared error handler (`400 INVALID_JSON`), so `-32700` is not used. `list_open_projects`
  returns M2's `Listing` objects unchanged.
- 2026-11-30: `POST /chat` is real: keyword routing, conversations saved per user,
  `conversationId` must be a uuid, and a tool failure returns an apology instead of an error.
- 2026-12-16: Sprint 2 contract: `get_project`, `get_escrow_status` and `get_trust_index` tools, who
  may see a project, and how `/chat` chooses the tool and the project. `get_project_details` is now
  called `get_project`. The AI model moves to Sprint 4 and `GET /chat/conversations` to Sprint 5, to
  match ClickUp.
- 2026-12-22: the three Sprint 2 tools and the `/chat` rules are real.
- 2026-12-24: "it" / "this" / "that" only point back when the conversation already has a project
  (review of #70). `fundedAmount` is real now that M2's investing is merged.
- 2026-12-26: question words and the rules' own words don't count when matching a project name
  (second review of #70).
