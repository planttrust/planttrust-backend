# Contract: m2-marketplace

**Owner:** Thilina
**Last updated:** 2026-12-22
**Module:** M2 – Investor Marketplace & Escrow

## 1. Module Responsibilities

M2 is responsible for:

- Displaying public plantation investment projects.
- Providing project listing information to the frontend and M3 AI assistant.
- Managing investor investments.
- Managing escrow records and escrow state transitions.
- Supporting peer-to-peer investment ownership transfers.
- Coordinating escrow releases with M3 and M4.
- Sending investment and escrow audit events to M5.
- Detecting unusual investment patterns and showing them to the Admin (Sprint 4).
- Requesting NFT minting for funded investments from M5 (Sprint 4).

M2 owns its investment and escrow data.

M2 must not directly access another module's database tables. Cross-module communication must happen through exported service functions.

---

## 2. Exported Functions (for other modules)

Other modules must import M2 functions only from:

`src/modules/m2-marketplace/m2.service.ts`

### 2.1 listingService.list()

**Signature:**

`listingService.list(): Promise<Listing[]>`

**Purpose:**

Returns public plantation projects available in the marketplace.

**Called by:**

- M3 – MCP AI & Scam Detection.
- M2 HTTP listing routes.

**Implementation (Sprint 1):**

- Retrieve projects through M4's `projectService.listOpen()`.
- Include projects with status `open` or `funded` only.
- Exclude draft and completed projects.
- Return only the approved public fields.
- Do not expose document file URLs.
- Set `fundedAmount` to the sum of the project's investments whose escrow state is `COMMITTED`, `LOCKED` or `RELEASED` (see fundedAmount below). It is `0` when there are none.
- Set `status` from M4's status (see Listing status below).
- Set `trustIndex` and `riskRank` to `null` and `certificateStatus` to `'none'` until M5 and M1 provide the data (see 4.2 and 4.4).

**Return type:**

```ts
export interface Listing {
  projectId: string;
  title: string;
  location: string;
  district: string;
  crop: string;
  fundingGoal: number;
  fundedAmount: number; // LKR; sum of COMMITTED, LOCKED and RELEASED investments; 0 when none
  expectedReturn: number;
  duration: number;
  photo: string | null;
  status: 'open' | 'funded';
  anchorId: string | null;
  trustIndex: number | null; // 0-100 from M5; null until available
  riskRank: number | null; // 1 = lowest risk; null until Trust Index is live
  certificateStatus: 'active' | 'revoked' | 'none'; // from M1; 'none' until available
}
```

**fundedAmount (Sprint 2):**

`fundedAmount` is the actual sum of `Investment.amount` for the project where the escrow state is `COMMITTED`, `LOCKED` or `RELEASED`. `PENDING` and `CANCELLED` investments are excluded. The marketplace listing response returns this value in `fundedAmount`; its type (`number`) and position in the response are unchanged.

**reservedAmount and available funding (Sprint 2):**

`reservedAmount` is a separate, internal calculation used only to accept new investments. It is the sum of `Investment.amount` for the project where the escrow state is `COMMITTED`, `LOCKED` or `RELEASED`, plus `PENDING` reservations that have not expired (see 2.4). `CANCELLED` does not reserve funding capacity, so cancelling releases the reserved capacity. An expired `PENDING` reservation stops counting at once, even before it is moved to `CANCELLED`.

`available funding = fundingGoal - reservedAmount`

| Value            | Escrow states counted                                  | Used for                                   |
| ---------------- | ------------------------------------------------------ | ------------------------------------------ |
| `fundedAmount`   | `COMMITTED`, `LOCKED`, `RELEASED`                      | Public listing field, progress, `funded`   |
| `reservedAmount` | unexpired `PENDING`, `COMMITTED`, `LOCKED`, `RELEASED` | Capacity check when creating an investment |

`reservedAmount` is not returned by the API and does not change the definition of `fundedAmount`. The check runs inside the same database transaction that creates the investment and its `PENDING` escrow, after a PostgreSQL transaction-level advisory lock keyed by `projectId` (`pg_advisory_xact_lock`) is taken. Requests for the same project are serialized; different projects do not block each other.

Do not add a `fundedAmount` or `funded` column to M4's projects table.

The frontend calculates funding progress using:

`progress = (fundedAmount / fundingGoal) * 100`

The API does not need a separate percentage field.

**Listing status:**

M4 owns the project status. M2 starts from M4's status and may only raise it to `'funded'`.

```ts
status = m4.status === 'funded' || fundedAmount >= fundingGoal ? 'funded' : 'open';
```

- M2 never lowers a status that M4 reports as `'funded'`, and never changes M4's project status.
- In Sprint 1 `fundedAmount` is `0`, so the status is exactly M4's status (`'open'` or `'funded'`).
- From Sprint 2, a project also shows `'funded'` when `fundedAmount` (`COMMITTED`, `LOCKED` and `RELEASED` investments) reaches the funding goal. `PENDING` investments reserve capacity but do not count towards this.

**Filtering and ranking:**

- Sprint 1: the frontend does search and filtering on the full list. The API has no query parameters.
- Sprint 3: add `?sort=risk` (lowest risk first, by Trust Index) when the Trust Index is live.

**When the Listing type changes**, update the frontend copy (`src/modules/m2-marketplace/types.ts` and `mocks.ts`) in the same pull request.

### 2.2 escrowService.release()

**Signature:**

`escrowService.release(projectId: string, reportId: string): Promise<EscrowReleaseResult>`

**Purpose:**

Releases escrowed investment money for a project after M4 approves a progress report.

This is not an HTTP route. Only M4 calls it, and only after the approval is committed in M4's database.

**Called by:**

- M4 – Company Portal & Geofencing.

**Processing requirements (Sprint 3):**

1. Receive the projectId and approved reportId from M4.
2. Find the escrow records of the project that are in state `LOCKED`.
3. If none are `LOCKED`, return `REJECTED` (reason `NO_LOCKED_ESCROW`).
4. Call M3's `scamService.riskCheck()`. Block the release when the risk level is high (see 4.3).
5. Release funds only when the payment and authorisation checks pass.
6. For each escrow, in one database transaction: check the transition, insert the log row, set the state to `RELEASED`.
7. After the transaction commits, send `ESCROW_STATE_CHANGED` to M5.

**Idempotency:** calling `release()` twice with the same `reportId` must not release twice. The second call returns the first result. This is enforced by a unique key on `(escrowId, reportId)` in the transition log.

**Release rule (DECISION D1, pending until M4 confirms; must be resolved before Sprint 3 release implementation):**

A project has several milestones but each investment has one escrow. Choose one:

- **Option A (suggested for the MVP):** release all `LOCKED` escrows of the project only when the approved report belongs to the final milestone. Earlier approved reports are recorded but release nothing. This needs an M4 function to say whether a report is for the final milestone (see 4.1).
- **Option B:** release in milestone tranches (percentage per milestone). Needs a tranche table.

Until M4 confirms D1, Sprint 3 work on `release()` must not start. D1 does not block Sprint 2 implementation of investment creation, commit and cancellation, because those do not call `release()`.

**Return type:**

```ts
export interface EscrowReleaseResult {
  projectId: string;
  reportId: string;
  status: 'RELEASED' | 'BLOCKED' | 'REJECTED';
  // RELEASED = money released; BLOCKED = high risk, state stays LOCKED;
  // REJECTED = nothing to release or transition not allowed
  amount: number; // total released, 0 if not RELEASED
  releasedCount: number; // number of escrow records released
  reasons: string[]; // empty when RELEASED
}
```

**Current status:**

Sprint 1 stub. No actual money movement is implemented.

### 2.3 Escrow states and transitions

```ts
export type EscrowState = 'PENDING' | 'COMMITTED' | 'LOCKED' | 'RELEASED' | 'CANCELLED';
```

| From      | Allowed next states  | Who can trigger                                                                 |
| --------- | -------------------- | ------------------------------------------------------------------------------- |
| PENDING   | COMMITTED, CANCELLED | commit: owner investor. cancel: owner investor, admin. Expiry: system (see 2.4) |
| COMMITTED | LOCKED, CANCELLED    | lock: automatic. cancel: owner investor, admin                                  |
| LOCKED    | RELEASED, CANCELLED  | release: only `escrowService.release()`. cancel: admin only                     |
| RELEASED  | none (final)         | –                                                                               |
| CANCELLED | none (final)         | –                                                                               |

**Rules:**

- Any move not in the table is rejected with HTTP 409.
- Commit moves PENDING to COMMITTED. In the same request, when the listing status is `open`, M2 then moves COMMITTED to LOCKED (two transitions, two audit events).
- Each state change runs in one database transaction: re-read the state, check the table, update the escrow with a compare-and-set (`where state = expected`), then read the previous hash, insert the log row and its hash. If no row is updated, return 409. Any failure rolls back the whole transaction. The compare-and-set comes first because it locks the escrow row, so the hash chain of one escrow cannot fork.
- **Retry of commit:** commit and the automatic lock are two transactions. If the lock fails, the escrow stays `COMMITTED`. Calling commit again only performs the lock; the commit transition is not written twice. Committing an escrow that is `LOCKED`, `RELEASED` or `CANCELLED` returns 409.
- **Lock condition:** the automatic lock depends on the underlying M4 project status (`projectService.getById()`), which must be `open`. It does not depend on M2's derived listing status. A listing may show `funded` because `fundedAmount >= fundingGoal`, but that must not stop an escrow from becoming `LOCKED` while M4 still reports the project as `open` (the investment that fills the goal is itself `COMMITTED` and counted in `fundedAmount`).
- **Commit result when nothing can be locked:** if the M4 project is not `open` (or cannot be found), commit returns 200 `{ state: 'COMMITTED' }` and writes no lock. The answer is the same for the same escrow state and project status, on the first call and on every repeat.
- **Cancellation reasons:** the transition `reason` for a cancellation is fixed text generated by the server (`Cancelled by investor`, `Cancelled by admin`, or `Reservation expired` for a system expiry). The cancel route accepts no free-text reason, so user input never enters the hash chain or the audit payload (see 6.4, rule 7).
- Who may trigger a change is checked in the service layer (`m2.escrowService.ts`) and again against the state inside the transaction, not in the state machine.
- Audit events are sent only after the transaction commits. A failed audit call never undoes the state change.
- Money is simulated. No real money moves.
- Investments are rejected when `amount <= 0`, when the M4 project status is not `open`, or when the amount is more than the available funding (`fundingGoal - reservedAmount`, see 2.1). The capacity check runs inside the investment-creation transaction under the per-project advisory lock, so concurrent requests cannot together exceed the funding goal. This check uses `reservedAmount`; it does not use or change `fundedAmount`.

### 2.4 Reservation expiry

A `PENDING` investment reserves funding capacity for **30 minutes** from `createdAt`. It is expired from the exact moment `createdAt + 30 minutes` is reached. `COMMITTED`, `LOCKED` and `RELEASED` never expire.

- **Capacity:** an expired reservation stops counting towards `reservedAmount` immediately, whether or not it has been cancelled.
- **Clock:** PostgreSQL's `clock_timestamp()`, read after the project lock is taken, sets `createdAt` and decides expiry.
- **Lazy cancellation:** there is no scheduler. An expired reservation is moved `PENDING -> CANCELLED` (actor `system`, reason `Reservation expired`) when it is committed or cancelled, or when a new investment is made in the same project. The last case is a best-effort sweep of at most 50 rows, oldest first; its failure never blocks the new investment. An untouched row can therefore stay `PENDING` after `expiresAt`.
- **Commit after expiry:** the cancellation is saved first, then the answer is 409 `RESERVATION_EXPIRED`. Every later commit of that investment gets the same code.
- **Cancel after expiry:** 200 `CANCELLED` for the owner investor or an admin, recorded as the system expiry. Repeating it also returns 200.
- **Ownership and roles:** unchanged. Another investor gets the same 404 as for an unknown id.
- **Locking:** every funding state change (create, commit, the automatic lock, cancel, expiry) takes the same per-project advisory lock before changing escrow state. `release()` (Sprint 3) must do the same.
- **Audit:** an expiry sends one `ESCROW_STATE_CHANGED` event after the transaction commits.

---

## 3. HTTP Routes (for the frontend)

Base path:

`/api/marketplace`

### 3.1 GET /health

| Property       | Value                        |
| -------------- | ---------------------------- |
| Method         | GET                          |
| Path           | `/health`                    |
| Authentication | None                         |
| Purpose        | Check M2 module availability |

**Response:**

```json
{
  "module": "m2-marketplace",
  "status": "ok"
}
```

### 3.2 GET /listings

| Property       | Value                                |
| -------------- | ------------------------------------ |
| Method         | GET                                  |
| Path           | `/listings`                          |
| Authentication | None                                 |
| Purpose        | Retrieve public marketplace projects |
| Sprint         | 1                                    |

**Access:** Public. Login is not required.

**Requirements:**

- Return projects with status `open` or `funded` only.
- Do not return draft or completed projects.
- Return only approved public fields.
- Do not expose document file URLs.
- Return an empty array when no eligible projects exist.

**Response example:**

```json
[
  {
    "projectId": "project-1",
    "title": "Kandy Tea Plantation",
    "location": "Kandy",
    "district": "Kandy",
    "crop": "Tea",
    "fundingGoal": 5000000,
    "fundedAmount": 0,
    "expectedReturn": 12,
    "duration": 36,
    "photo": "https://example.com/public/project-photo.jpg",
    "status": "open",
    "anchorId": "anchor-123",
    "trustIndex": null,
    "riskRank": null,
    "certificateStatus": "none"
  }
]
```

The example values are illustrative.

### 3.3 GET /listings/:projectId

| Property       | Value                       |
| -------------- | --------------------------- |
| Method         | GET                         |
| Path           | `/listings/:projectId`      |
| Authentication | None                        |
| Purpose        | Retrieve one public project |
| Sprint         | 1                           |

**Access:** Public. Login is not required.

**Requirements:**

1. Retrieve the project through M4's `projectService.getById(projectId)`.
2. Return the project only if its status is `open` or `funded`.
3. Return HTTP `404 Not Found` if the project does not exist, is a draft, or is completed.
4. Return only approved public fields.
5. Do not expose document file URLs.
6. Set `fundedAmount` to `0` until Sprint 2.

The response has the same shape as one item of `GET /listings`.

### 3.4 Investor routes (Sprint 2)

All routes require login (401 when not logged in). The role differs per route, as shown in the "Who" column: the investor-only routes need the role `investor`, and the cancel and detail routes also accept `admin`. The investor id always comes from the token, never from the request body. "Owner investor" means the investor who made the investment; another investor gets 404, exactly as for an unknown id. (`POST /fund` is replaced by `POST /investments`.)

| Method | Path                      | Who                   | Purpose                                                                                                  |
| ------ | ------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------- |
| POST   | `/investments`            | investor              | Create an investment and its PENDING escrow. Body: `projectId`, `amount`                                 |
| POST   | `/investments/:id/commit` | owner investor        | PENDING to COMMITTED, then LOCKED. Retry on a `COMMITTED` escrow is idempotent (see 2.3). Admin gets 403 |
| POST   | `/investments/:id/cancel` | owner investor, admin | Move to CANCELLED (see 2.3). An admin may cancel any investment; an investor only their own              |
| GET    | `/investments/mine`       | investor              | My investments with escrow state. Admin gets 403                                                         |
| GET    | `/investments/:id`        | owner investor, admin | One investment with its transition history. An admin may view any investment                             |

**POST /investments requirements:**

- Validate the project through M4's `projectService.getById()`.
- Validate the investor through M1's `userService.getVerified()`.
- Read the Trust Index through M5's `trustIndexService.get(companyId)` and store its `.score` as `trustIndexSnapshot`. When `components` is empty, M5 has not calculated a score yet (the Sprint 2 stub returns score 50 with `{}`), so store `null`. With at least one component, store the score unchanged, including a real 50. The `INVESTMENT_CREATED` payload keeps the `trustIndexSnapshot` key, with the stored value (`number` or `null`).
- Create the Investment and the PENDING EscrowRecord in one transaction.
- After the transaction commits, send `INVESTMENT_CREATED` to M5. A failed audit call is logged and never undoes the investment.

#### 3.4.1 Response formats (Sprint 2)

All amounts are LKR numbers. All timestamps are ISO 8601 UTC strings. Error bodies use the common shape `{ "error": { "code", "message", "details" } }`.

**InvestmentView** (used by create and `mine`):

```ts
interface InvestmentView {
  id: string;
  investorId: string;
  projectId: string;
  amount: number;
  trustIndexSnapshot: number | null;
  state: EscrowState; // the state of the escrow record
  createdAt: string;
  expiresAt: string | null; // end of the 30-minute reservation while PENDING, otherwise null (see 2.4)
}
```

While `state` is `PENDING`, an `expiresAt` in the past means the reservation has expired but is not yet cancelled (see 2.4). The frontend should treat it as expired.

**POST /investments**

Request body: `{ "projectId": string, "amount": number }`. Any other field (for example `investorId`) is ignored.

HTTP 201:

```json
{
  "id": "investment-id",
  "investorId": "investor-id",
  "projectId": "project-id",
  "amount": 10000,
  "trustIndexSnapshot": null,
  "state": "PENDING",
  "createdAt": "2026-12-17T10:00:00.000Z",
  "expiresAt": "2026-12-17T10:30:00.000Z"
}
```

`state` is always `PENDING` on creation.

**POST /investments/:id/commit**

No request body. HTTP 200:

```json
{ "state": "LOCKED" }
```

`state` is `LOCKED` when the automatic lock happens. It is `COMMITTED` when the lock does not happen: the M4 project is not `open` or cannot be found (see 2.3). A retry on a `COMMITTED` escrow performs only the lock and returns `LOCKED` or `COMMITTED`. The answer is the same for the same escrow state and project status.

HTTP 409 `RESERVATION_EXPIRED` when the reservation has expired (see 2.4). The investment is `CANCELLED` by then, and the investor has to create a new one.

**POST /investments/:id/cancel**

No request body (free text is not accepted, see 2.3). HTTP 200:

```json
{ "state": "CANCELLED" }
```

An expired reservation also returns this, on every call (see 2.4).

**GET /investments/mine**

HTTP 200: an array of `InvestmentView`, newest first. The array is empty when the investor has no investments. Only the logged-in investor's investments are returned.

```json
[
  {
    "id": "investment-id",
    "investorId": "investor-id",
    "projectId": "project-id",
    "amount": 10000,
    "trustIndexSnapshot": null,
    "state": "LOCKED",
    "createdAt": "2026-12-17T10:00:00.000Z",
    "expiresAt": null
  }
]
```

**GET /investments/:id**

HTTP 200: an `InvestmentView` plus `transitions[]`, the escrow transition history, oldest first. The initial PENDING state has no row (see 5.3), so `transitions` is empty until the first commit or cancel.

```ts
interface InvestmentDetailView extends InvestmentView {
  transitions: {
    id: string; // the refId of the ESCROW_STATE_CHANGED event
    from: EscrowState | null;
    to: EscrowState;
    actorId: string; // user id, or 'system' for the automatic lock
    reason: string; // fixed server text
    reportId: string | null; // set only on release
    previousHash: string; // 64 hex characters; ZERO_HASH for the first row
    transitionHash: string;
    createdAt: string;
  }[];
}
```

```json
{
  "id": "investment-id",
  "investorId": "investor-id",
  "projectId": "project-id",
  "amount": 10000,
  "trustIndexSnapshot": null,
  "state": "LOCKED",
  "createdAt": "2026-12-17T10:00:00.000Z",
  "expiresAt": null,
  "transitions": [
    {
      "id": "transition-1",
      "from": "PENDING",
      "to": "COMMITTED",
      "actorId": "investor-id",
      "reason": "Investor committed funds",
      "reportId": null,
      "previousHash": "0000000000000000000000000000000000000000000000000000000000000000",
      "transitionHash": "3f2a9c4e8b1d7065a4c3e2f1b0d9c8a7f6e5d4c3b2a1908f7e6d5c4b3a291807",
      "createdAt": "2026-12-17T10:01:00.000Z"
    },
    {
      "id": "transition-2",
      "from": "COMMITTED",
      "to": "LOCKED",
      "actorId": "system",
      "reason": "Automatic lock after commit while the listing is open",
      "reportId": null,
      "previousHash": "3f2a9c4e8b1d7065a4c3e2f1b0d9c8a7f6e5d4c3b2a1908f7e6d5c4b3a291807",
      "transitionHash": "9b8a7c6d5e4f30211203f4e5d6c7b8a99a8b7c6d5e4f3021120314253647586a",
      "createdAt": "2026-12-17T10:01:00.001Z"
    }
  ]
}
```

#### 3.4.2 Validation and authorization

Checks run in this order: login (401), role (403), request validation (400), then the service checks.

**POST /investments validation:**

| Check                                                                                   | Status |
| --------------------------------------------------------------------------------------- | ------ |
| `projectId` missing or not a non-empty string                                           | 400    |
| `amount` missing, not a number (a string is rejected), `<= 0`, or above 999999999999.99 | 400    |
| `amount` has more than two decimal places                                               | 400    |
| Investor not found, not role `investor`, or not verified (`getVerified()`)              | 403    |
| Project not found                                                                       | 404    |
| M4 project status is not `open` (draft, funded, completed)                              | 409    |
| Available funding (`fundingGoal - reservedAmount`) is `<= 0`                            | 409    |
| `amount` is more than the available funding                                             | 409    |

The API maximum of `999999999999.99` comes from the largest allowed project funding goal (M4 `Project.fundingGoal` is `Decimal(14,2)`), not from the `Investment.amount` column. `Investment.amount` is `Decimal(18,2)` (section 5.1), so the database can store larger values than the API accepts. The API limit is lower on purpose: no single investment can be larger than the project it funds.

The investor is read from the token only (`req.user.id`).

**Authorization per route:**

| Route                          | Not logged in | Allowed roles       | Other rules                                                                                                                                                                                                                                                                                              |
| ------------------------------ | ------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /investments`            | 401           | `investor`          | Other roles get 403.                                                                                                                                                                                                                                                                                     |
| `POST /investments/:id/commit` | 401           | `investor`          | Admin and other roles get 403. Another investor's investment and an unknown id get the same 404.                                                                                                                                                                                                         |
| `POST /investments/:id/cancel` | 401           | `investor`, `admin` | Investor: own investment only (another investor's gets the same 404 as an unknown id), from `PENDING` or `COMMITTED`. From `LOCKED` an investor gets 403; admin may cancel. `RELEASED` and `CANCELLED` get 409, except a reservation cancelled by expiry, which gets 200 (see 2.4). Unknown id gets 404. |
| `GET /investments/mine`        | 401           | `investor`          | Admin and other roles get 403.                                                                                                                                                                                                                                                                           |
| `GET /investments/:id`         | 401           | `investor`, `admin` | Investor: own investment only (another investor's gets the same 404 as an unknown id). Admin may view any. `regulator` and `company` get 403.                                                                                                                                                            |

### 3.5 GET /escrow/:projectId/history

| Property       | Value                        |
| -------------- | ---------------------------- |
| Method         | GET                          |
| Path           | `/escrow/:projectId/history` |
| Authentication | Required                     |
| Required role  | `admin`                      |
| Sprint         | 3                            |

**Purpose:**

Retrieves escrow state transition history for a project. Investors see the history of their own investments through `GET /investments/:id`, not through this route.

Detailed response format will be defined before Sprint 3 implementation.

### 3.6 Transfer and anomaly routes (Sprint 4)

| Method | Path                    | Who      | Purpose                                                       |
| ------ | ----------------------- | -------- | ------------------------------------------------------------- |
| POST   | `/transfers`            | investor | P2P transfer of a stake. Body: `investmentId`, `toInvestorId` |
| GET    | `/anomalies`            | admin    | Open anomaly flags                                            |
| POST   | `/anomalies/:id/review` | admin    | Mark a flag as reviewed                                       |

### 3.7 Errors

| Status | When                                                                                                                                   |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | Invalid input (amount <= 0, wrong type)                                                                                                |
| 401    | Not logged in                                                                                                                          |
| 403    | Wrong role, investor not verified, owner cancelling `LOCKED`                                                                           |
| 404    | Not found, project not public, or another investor's investment                                                                        |
| 409    | Illegal state change, project not open, amount above remaining funding, concurrent change, expired reservation (`RESERVATION_EXPIRED`) |

"Project not open" returns 409 only when **creating** an investment (`POST /investments`). It does not apply to `POST /investments/:id/commit`: when the M4 project is not `open` (or cannot be found) at commit time, commit returns 200 `{ state: 'COMMITTED' }` and writes no lock (see 2.3). Commit returns 409 only for an illegal state change (the escrow is `LOCKED`, `RELEASED` or `CANCELLED`) a concurrent change, or the reservation has expired.

---

## 4. Cross-Module Integration

### 4.1 M2 ↔ M4: Project information

M4 owns project information.

M2 must retrieve project information through:

`src/modules/m4-geofencing/m4.service.ts`

**Required functions:**

```ts
projectService.listOpen(): Promise<ProjectSummary[]>

projectService.getById(
  projectId: string
): Promise<ProjectSummary | null>
```

M2 uses:

- `listOpen()` to retrieve marketplace projects.
- `getById()` to retrieve an individual project.

**Required M4 interface update:**

M4 provides all required marketplace project information through its exported `ProjectSummary` interface:

- `id`, `companyId`, `title`, `location`, `fundingGoal`, `status`
- `district`, `cropType`, `expectedReturnPct`, `durationMonths`, `photoUrl`, `anchorId`

M2 maps these fields to the public Listing response. `companyId` is used internally and must never appear in public Listing responses. M4 `listOpen()` returns both `open` and `funded` projects. M2 filters out `draft` and `completed` projects.

**M2 field mapping:**

M2 maps the M4 `ProjectSummary` fields to the public Listing fields as follows:

| M4 ProjectSummary field | M2 Listing field |
| ----------------------- | ---------------- |
| `cropType`              | `crop`           |
| `expectedReturnPct`     | `expectedReturn` |
| `durationMonths`        | `duration`       |
| `photoUrl`              | `photo`          |

M2 must preserve the other required fields, including `district`, `anchorId`, and `companyId` internally. `companyId` must not appear in public Listing responses.

M4's `listOpen()` must provide both `open` and `funded` projects for marketplace listing purposes.

M2 must filter out `draft` and `completed` projects.

`fundedAmount` remains exclusively M2's responsibility.

M2 must not query M4's project tables directly.

**Needed for decision D1 (Option A):**

An M4 function such as:

`projectService.isFinalMilestoneReport(reportId): Promise<boolean>`

**M4 calling rule:**

M4 calls `escrowService.release()` only after its approval is committed, and must handle the results `BLOCKED` and `REJECTED`.

### 4.2 M2 → M1: Investor verification and certificate status

M2 uses:

`userService.getVerified(userId)`

Source:

`src/modules/m1-users/m1.service.ts`

Used during Sprint 2 investing functionality to validate the investor. If the investor is not verified, M2 returns HTTP 403.

M2 also needs a way to read a company's certificate status for the listing:

`certificateService.getStatus(companyId): Promise<'active' | 'revoked' | 'none'>`

This function is to be added by M1. Until it is available, M2 returns `'none'`.

M2 must not access M1's user tables directly.

### 4.3 M2 → M3: Risk checking

M2 uses:

`scamService.riskCheck()`

Source:

`src/modules/m3-mcp-ai/m3.service.ts`

Used during Sprint 3 escrow release processing.

- **High** risk: the release is blocked (`BLOCKED`), and the state stays `LOCKED`.
- **Medium** risk: the release goes ahead, and the risk level is written in the transition reason.
- **Low** risk: the release goes ahead.

When a release is blocked, an Admin can retry it with:

`POST /escrow/:projectId/retry-release`

(Sprint 3; to be defined.)

M2 must not create duplicate `SCAM_FLAG` events. M3 is responsible for anchoring its own scam flags.

### 4.4 M2 → M5: Blockchain audit

M2 uses:

- `auditService.anchor(type, refId, data)`
- `trustIndexService.get(companyId)` returns a `TrustIndex` object containing `companyId`, `score`, `components`, and `updatedAt`. M2 must use `.score` when it needs the numerical Trust Index.
- `auditService.mint()` (Sprint 4, see 6.4)

Source:

`src/modules/m5-audit/m5.service.ts`

M2 sends the following event types:

- `INVESTMENT_CREATED`
- `ESCROW_STATE_CHANGED`
- `OWNERSHIP_TRANSFER`

The corresponding event definitions are documented in Section 6.

M2 must not directly access M5's database tables.

---

## 5. Database Tables (owned by M2)

M2 owns the following Prisma models.

**File:**

`prisma/schema/m2-marketplace.prisma`

### 5.1 Investment (Sprint 1)

Stores investor investments in plantation projects.

- `id`, `investorId`, `projectId` (plain UUID strings).
- `amount` as `Decimal(18,2)`. Do not use `Float` for money.
- `trustIndexSnapshot` (nullable) and `riskRankScore` (nullable).
- `createdAt`.
- There is no separate status column. The state of an investment is the state of its escrow record.

### 5.2 EscrowRecord (Sprint 1)

Stores escrow information associated with an investment.

- One record per investment (`investmentId` is unique).
- `state` of type `EscrowState` (default `PENDING`) and `updatedAt`.

### 5.3 EscrowStateTransition (Sprint 1)

Stores the history of escrow state changes.

**Append-only:** Rows are never updated or deleted. A database trigger in the migration must reject UPDATE and DELETE.

Fields:

- `escrowId`
- `fromState` (nullable)
- `toState`
- `actorId`
- `reason`
- `reportId` (nullable; set on release)
- `previousHash`
- `transitionHash` (unique)
- `createdAt`

**Hash chain:**

`transitionHash = SHA-256(previousHash + canonicalStringify(transitionData))`

- `+` is plain string concatenation (`previousHash` is always 64 hex characters).
- `transitionData` has exactly these nine fields: `id`, `escrowId`, `fromState`, `toState`, `actorId`, `reason`, `reportId`, `previousHash`, `createdAt`. `previousHash` appears both as the prefix and inside the data.
- `canonicalStringify()` and `sha256()` are the functions in `src/modules/m5-audit/m5.hashing.ts`: keys sorted, no whitespace, `Date` values written as ISO 8601 UTC with milliseconds (`2026-12-01T10:00:00.000Z`). `reportId` and `fromState` are `null` when empty, never omitted.
- **Genesis:** the first transition of an escrow has `previousHash` = 64 zeros (`ZERO_HASH`). There is no separate `null -> PENDING` row; the initial PENDING state is covered by the `INVESTMENT_CREATED` audit event (6.1). Every later row uses the `transitionHash` of the row before it.
- **Ordering:** M2 sets `id` and `createdAt` in the application before hashing. `createdAt = max(now, previousRow.createdAt + 1 ms)`, so the order of an escrow's rows by `createdAt` is never ambiguous.
- `previousHash` and the new row are written in the same transaction that changes the escrow state (see 2.3).

M2 computes the transition hash when inserting the row. The hash is sent to M5 inside the event data.

Never store the M5 anchor result by updating this row.

### 5.4 P2PTransfer (Sprint 1)

Stores peer-to-peer investment ownership transfers.

Fields:

- `investmentId`
- `fromInvestorId`
- `toInvestorId`
- `amount`
- `status`
- `createdAt`

A transfer changes the owner of the Investment. The transfer history remains in this table.

The table is created in Sprint 1, but P2P transfer business logic is implemented in Sprint 4.

### 5.5 InvestmentNft and InvestmentAnomalyFlag (Sprint 4)

These models support Sprint 4 functionality. They are **not required for the Sprint 1 migration** and will be added in Sprint 4 when their functionality is implemented.

**InvestmentNft:**

- `investmentId` (unique)
- `nftId`
- `txHash`
- `mintedAt`

**InvestmentAnomalyFlag:**

- `investmentId`
- `signalType`
- `severity`
- `score`
- `reviewedBy`
- `reviewedAt`
- `flaggedAt`

### 5.6 Database rules

- M2 owns and edits only `m2-marketplace.prisma`.
- Use module-prefixed enum names, such as `EscrowState`.
- Use `@@map()` for database table names.
- Table names:
  - `investments`
  - `escrow_ledger`
  - `escrow_state_transitions`
  - `p2p_transfers`
  - `investment_nfts` (Sprint 4)
  - `investment_anomaly_flags` (Sprint 4)
- Use plain `String` identifiers for cross-module references.
- Add indexes for `projectId` and `investorId`.
- Do not add Prisma relations to M1 or M4 models.
- Validate cross-module references through their exported service functions.
- Do not add a `fundedAmount` column to M4's projects table.
- Do not implement investment or escrow business logic in Sprint 1. Sprint 1 introduces the required models.
- A pure escrow state-machine function with unit tests and no database access is allowed in Sprint 1.

### 5.7 Database model creation plan

| Model                 | Create in |
| --------------------- | --------- |
| Investment            | Sprint 1  |
| EscrowRecord          | Sprint 1  |
| EscrowStateTransition | Sprint 1  |
| P2PTransfer           | Sprint 1  |
| InvestmentNft         | Sprint 4  |
| InvestmentAnomalyFlag | Sprint 4  |

**Sprint 1 migration scope:**

Only these four models will be included in the Sprint 1 migration:

1. `Investment`
2. `EscrowRecord`
3. `EscrowStateTransition`
4. `P2PTransfer`

`InvestmentNft` and `InvestmentAnomalyFlag` must not be included in the Sprint 1 migration.

Wait for M1 and M4 schema changes to merge into `develop` before generating the M2 migration.

Migration command:

```powershell
npm run db:migrate -- --name m2_investments
```

Do not modify migrations already merged by another module.

---

## 6. M5 Audit Event Definitions

M2 sends audit events through:

`auditService.anchor(type, refId, data)`

M2 must use the event types defined in M5's `AnchorType`:

- `INVESTMENT_CREATED`
- `ESCROW_STATE_CHANGED`
- `OWNERSHIP_TRANSFER`

These event types were agreed with M5 on 2026-11-22.

### 6.1 INVESTMENT_CREATED

**Purpose:**

Records the creation of an investment and its initial PENDING escrow record.

**Trigger:**

After the investment and initial PENDING escrow record are successfully created and the database transaction commits.

**refId:**

Investment ID.

**Data payload:**

```ts
{
  investorId: string;
  projectId: string;
  amount: number;
  trustIndexSnapshot: number | null;
}
```

The initial PENDING escrow state is covered by this event. Do not create a separate `ESCROW_STATE_CHANGED` event for the initial PENDING state.

### 6.2 ESCROW_STATE_CHANGED

**Purpose:**

Records subsequent escrow state changes.

**Trigger:**

Whenever an escrow record changes to one of these states:

- `COMMITTED`
- `LOCKED`
- `RELEASED`
- `CANCELLED`

**refId:**

Escrow state transition row ID.

**Data payload:**

```ts
{
  escrowId: string;
  investmentId: string;
  projectId: string;
  from: EscrowState;
  to: EscrowState;
  actor: string; // user id or 'system'
  reason: string;
  transitionHash: string; // computed by M2 when the row is inserted (see 5.3)
}
```

Each state transition must generate its own audit event.

### 6.3 OWNERSHIP_TRANSFER

**Purpose:**

Records a peer-to-peer investment ownership transfer.

**Trigger:**

After the ownership transfer is successfully committed.

**refId:**

P2P transfer ID.

**Data payload:**

```ts
{
  investmentId: string;
  fromInvestorId: string;
  toInvestorId: string;
  amount: number;
}
```

### 6.4 Audit processing rules

1. Call `auditService.anchor()` only after the related database transaction commits.
2. Never call it inside a database transaction.
3. Use a unique `refId` for each logical event.
4. Repeated delivery of the same logical event must not create duplicate audit records. M5 is responsible for enforcing deduplication (confirm this is written in M5's contract).
5. Audit failures must not be treated as successful blockchain anchoring. A failed anchor never undoes the state change.
6. Follow M5's pending and retry handling for temporary anchoring failures.

   **Outstanding integration concern (M5):** M5 currently has no retry. `auditService.anchor()` only stores the event hash as `pending`; XRPL submission and retries are planned for M5's Sprint 2. If `anchor()` itself throws (for example a database failure), nothing is stored and M2 only logs the error, so that event is not sent again. M2 has no reconciliation job. Confirm M5's retry behaviour with M5 before relying on audit completeness.

7. Do not send raw documents, document contents, personal names, addresses, raw GPS coordinates or other unnecessary personal information in audit payloads.
8. Do not create a separate minting event. NFT minting is handled through M5's `auditService.mint()` in Sprint 4. M2 requests the mint after the escrow reaches `COMMITTED` and stores the returned `nftId` and `txHash` in `InvestmentNft`. The `escrowRef` passed to `mint()` is the escrow record ID.

---

## 7. Sprint Implementation Plan

### Sprint 1 – Public Marketplace

**Backend:**

- Update this contract.
- Implement `GET /listings`.
- Implement `GET /listings/:projectId`.
- Integrate with M4's projectService.
- Filter public projects by status.
- Return only approved public fields.
- Set `fundedAmount` to zero; `trustIndex`, `riskRank` to null; `certificateStatus` to `'none'`.
- Add tests using Vitest and Supertest.
- Update Postman collection.
- Add the four Sprint 1 M2 Prisma models (Sections 5.1–5.4) and the `EscrowState` enum after M1 and M4 schema changes are merged.
- Do not add `InvestmentNft` or `InvestmentAnomalyFlag` to the Sprint 1 migration. These models are added in Sprint 4.
- Optional: the pure state-machine function (2.3) with unit tests for every pair of states.

**Frontend:**

- Build the Explore Projects page.
- Display project cards.
- Display funding progress using `fundedAmount` and `fundingGoal`.
- Implement project search and filtering (in the frontend).
- Implement loading, empty and error states.
- Build the project overview page.
- Use mock data until the backend listing endpoints are available.
- Update `types.ts` and `mocks.ts` for the new Listing fields.

**Audit:**

Document future M2 audit events. Investment and escrow audit functionality will be implemented in later sprints.

### Sprint 2 – Investing

- Start D1 (release rule) with M4 and write it in Section 2.2. D1 does not block this sprint's create, commit and cancel work, but must be resolved before Sprint 3 release implementation.
- Implement `POST /investments`, `commit` (with automatic lock), `cancel`, `GET /investments/mine`, `GET /investments/:id`.
- Validate investor login and verification.
- Create Investment records with `trustIndexSnapshot`.
- Create initial PENDING EscrowRecord records.
- Write transition rows with the hash chain, using one transaction per state change.
- Calculate `fundedAmount` from COMMITTED, LOCKED and RELEASED investments; derive the listing status.
- Send `INVESTMENT_CREATED` and `ESCROW_STATE_CHANGED` audit events.
- Email on state change if a shared notification service exists.

### Sprint 3 – Escrow Release

- Integrate M3 risk checking.
- Process approved progress reports from M4 (idempotent, with REJECTED and BLOCKED results).
- Release or block escrow funds.
- Record escrow state transitions.
- Implement escrow history endpoint (admin).
- Send `ESCROW_STATE_CHANGED` audit events.
- Add `?sort=risk` once the Trust Index is live.

### Sprint 4 – P2P Ownership Transfer, NFT and Anomalies

- Implement peer-to-peer investment transfers in one transaction.
- Update investment ownership.
- Record P2P transfer information.
- Send `OWNERSHIP_TRANSFER` audit events.
- Add the `InvestmentNft` model and migration.
- Request NFT minting through M5 after the agreed investment state is reached.
- Add the `InvestmentAnomalyFlag` model and migration.
- Implement the anomaly detector v1 and the Admin anomaly routes.

---

## 8. Testing Requirements

Every implemented M2 route and exported service function must have tests.

**Sprint 1 tests must cover:**

- M2 health endpoint returns HTTP 200.
- GET `/listings` returns eligible public projects.
- GET `/listings` excludes draft projects.
- GET `/listings` excludes completed projects.
- GET `/listings` returns an empty array when no eligible projects exist.
- GET `/listings/:projectId` returns an eligible project.
- GET `/listings/:projectId` returns HTTP 404 for a missing project.
- GET `/listings/:projectId` returns HTTP 404 for a draft project.
- GET `/listings/:projectId` returns HTTP 404 for a completed project.
- Public responses do not contain document file URLs.
- `fundedAmount` is zero in Sprint 1.
- A project that M4 reports as `funded` is returned as `funded` even though `fundedAmount` is zero.
- A project that M4 reports as `open` is returned as `open` in Sprint 1.
- `listingService.list()` returns the expected public listing information.
- Public responses do not contain `companyId`.

**Sprint 2 and later tests must cover:**

- All 25 pairs of states (allowed and not allowed).
- Amount <= 0, unknown project, project not open, amount above remaining funding.
- A non-investor gets 403; an unverified investor gets 403; another investor's investment gets the same 404 as an unknown id.
- Committing an escrow that is `COMMITTED` is an idempotent retry: it writes no second commit transition and may complete the automatic lock (200 `COMMITTED`, or 200 `LOCKED` when the lock succeeds).
- Committing an escrow that is `LOCKED`, `RELEASED` or `CANCELLED` gets 409.
- Reservation expiry (2.4): the 30-minute boundary, capacity reuse, commit and cancel after expiry, and the create, commit, cancel and sweep races against PostgreSQL.
- The transaction rolls back when the log insert fails.
- Releasing twice with the same `reportId` releases once.
- Release is rejected when nothing is `LOCKED`, and blocked on high risk.
- A P2P transfer rolls back when a step fails.

**Testing framework:**

- Vitest
- Supertest

---

## 9. Open Agreements (other owners must confirm)

These items need agreement from other module owners. Until an owner confirms, the status stays **Pending**. When agreed, change it to `Agreed (date, link to the comment or pull request)`.

| #   | Item                                                                                                                                                                                             | With             | Needed by                                  | Status                                        | Until agreed                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- | ------------------------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1   | M4 `ProjectSummary` adds `district`, `cropType`, `expectedReturnPct`, `durationMonths`, `photoUrl`, `anchorId` and `companyId`. M2 maps the M4 fields to its public Listing fields.              | M4               | Sprint 1 (before the listing PR is merged) | Pending                                       | M2 tests use a mocked `projectService`. Do not merge the listing PR until M4's service returns these fields. |
| 2   | M4 `listOpen()` returns projects with status `open` and `funded`                                                                                                                                 | M4               | Sprint 1                                   | Pending                                       | Same as above.                                                                                               |
| 3   | M4 alone sets and changes the project status. M2 never writes it (see Listing status)                                                                                                            | M4               | Sprint 1                                   | Pending                                       | Follow the rule in 2.1.                                                                                      |
| 4   | Release rule D1 (final milestone or tranches) and `projectService.isFinalMilestoneReport(reportId)`                                                                                              | M4               | Before Sprint 3 (release implementation)   | Pending                                       | Do not start `release()`. Does not block Sprint 2 create, commit and cancel.                                 |
| 5   | M4 calls `escrowService.release()` only after its approval is committed, and handles `BLOCKED` and `REJECTED`                                                                                    | M4               | Sprint 3                                   | Pending                                       | –                                                                                                            |
| 6   | `userService.getVerified(userId)`: verified means KYC approved. Until Sprint 3, all users count as verified.                                                                                     | M1               | Sprint 2                                   | Agreed (2026-11-24, reviewer confirmation)    | Use the existing verified stub until KYC is implemented.                                                     |
| 7   | `certificateService.getStatus(companyId)` will be available in Sprint 4 when certificate functionality is implemented.                                                                           | M1               | Sprint 4                                   | Agreed (2026-11-24, reviewer confirmation)    | Keep `certificateStatus` as `'none'` until then.                                                             |
| 8   | Keep both `admin` and `regulator` roles. Admin handles review operations; regulator only views dashboards. M2 admin routes use `admin`.                                                          | M1 / team leader | Sprint 2                                   | Agreed (2026-11-24, reviewer confirmation)    | Use `admin` for M2 admin routes.                                                                             |
| 9   | M5 `AnchorType` contains `INVESTMENT_CREATED`, `ESCROW_STATE_CHANGED`, `OWNERSHIP_TRANSFER`; `INVESTMENT_FUNDED` and `ESCROW_RELEASED` have been removed.                                        | M5               | Before Sprint 2                            | Agreed (PR #42 merged)                        | Use the confirmed event types.                                                                               |
| 10  | M5 removes duplicate audit events: repeated delivery of the same logical event (same `type`, `refId` and `data`) shares one stored row and receipt.                                              | M5               | Sprint 2                                   | Agreed (M5 contract, `contracts/m5-audit.md`) | Rely on M5 deduplication; M2 still uses a unique `refId` per logical event (6.4).                            |
| 11  | `trustIndexService.get(companyId)` returns a `TrustIndex` object containing `companyId`, `score`, `components`, and `updatedAt`; M2 reads `.score`. Add `getMany(companyIds)` for batch ranking. | M5               | Sprint 2 (`get`), Sprint 3 (`getMany`)     | Pending                                       | `trustIndex` and `riskRank` stay `null` until marketplace integration is ready.                              |
| 12  | `auditService.mint()`: called after COMMITTED, `escrowRef` is the escrow record id, returns `nftId` and `txHash`                                                                                 | M5               | Sprint 4                                   | Pending                                       | –                                                                                                            |
| 13  | `scamService.riskCheck()` levels: high blocks, medium proceeds with the level in the reason                                                                                                      | M3               | Sprint 3                                   | Pending                                       | –                                                                                                            |
| 14  | A shared notification service for emails on state changes                                                                                                                                        | Team leader      | Sprint 2                                   | Pending                                       | Log the event only.                                                                                          |

---

## 10. Change Log

- 2026-11-19: Created from the Week 0 scaffold stubs.
- 2026-11-23: Updated for Sprint 1 public marketplace requirements, M4 project integration, M2 listing response fields, future investing requirements, database ownership, and M5 audit event definitions.
- 2026-11-23: Listing status now starts from M4's status and can only be raised to `funded`, fixing the Sprint 1 case where `fundedAmount` is `0`. Added Section 9, Open Agreements.
- 2026-11-23: Added escrow states and transitions, release result `REJECTED` and idempotency, release rule D1, investor routes, error codes, Listing fields `trustIndex`, `riskRank` and `certificateStatus`, definition of `fundedAmount`, append-only log with hash chain, Decimal for money, and extra database models.
- 2026-11-24: Updated database scope. `Investment`, `EscrowRecord`, `EscrowStateTransition` and `P2PTransfer` are Sprint 1 models. `InvestmentNft` and `InvestmentAnomalyFlag` are deferred to Sprint 4 and will be added with their functionality.
- 2026-11-24: Updated M4 `ProjectSummary` field names and M2 public field mappings; corrected the M5 `TrustIndex` response structure; clarified M1 verification, certificate status and role agreements; and marked M5 audit event agreement as completed after PR #42 merged.
- 2026-12-17: Sprint 2 escrow state machine. Section 5.3 now defines the exact hash fields, the `ZERO_HASH` genesis rule (no `null -> PENDING` row), the canonical serialization and the monotonic `createdAt` ordering. Section 2.3 now describes compare-and-set before insert, the retry of commit when the automatic lock failed, and where authorization is checked.
- 2026-12-17: Commit when the M4 project is not `open` returns 200 `COMMITTED` (also on retry). The automatic lock depends on the M4 project status, not on the derived listing status. Cancellation reasons are fixed server text. Recorded the missing M5 audit retry as an outstanding concern (6.4).
- 2026-12-17: Documentation corrections. Section 8: replaced "Committing twice gets 409" with the real retry behaviour (`COMMITTED` retry is idempotent and may complete the lock; `LOCKED`, `RELEASED` and `CANCELLED` get 409). Section 3.4: authentication and roles are now described per route (admin may cancel and view any investment). Section 3.7: "project not open" is 409 on create only; commit with a non-open M4 project stays 200 `COMMITTED`. Section 9: agreement #10 (M5 deduplication) is now Agreed; #11 stays Pending. D1 stays pending with M4, does not block Sprint 2 create, commit and cancel, and must be resolved before Sprint 3 release (agreement #4, Sections 2.2 and 7).
- 2026-12-17: Sprint 2 investment API. Section 3.4 now documents the actual response formats (create, commit, cancel, `mine`, detail with `transitions[]`) in 3.4.1, and the validation errors and per-route authorization in 3.4.2. No agreed decision was changed and the escrow state machine is unchanged.
- 2026-12-22: Sprint 2 monetary rules. The maximum investment `amount` is now `999999999999.99` (was `1e15`), the largest value that fits `Decimal(14,2)`. Section 2.1 states that `fundedAmount` is the actual sum of `COMMITTED`, `LOCKED` and `RELEASED` investments (`PENDING` and `CANCELLED` excluded), and separates it from the reserved amount (`PENDING`, `COMMITTED`, `LOCKED`, `RELEASED`; `CANCELLED` reserves nothing). The response structure and field types are unchanged.
- 2026-12-22: Ownership privacy (PR #69 review). `GET /investments/:id`, `commit` and `cancel` answer another investor's investment with the same 404 as an unknown id (previously 403). Wrong roles and an owner cancelling `LOCKED` still get 403; escrow transitions are unchanged.
- 2026-12-22: Trust Index snapshot (PR #69 review). `POST /investments` stores `trustIndexSnapshot: null` when the M5 `components` object is empty, instead of the placeholder score. Response field types, the M5 API and escrow behaviour are unchanged; rows already stored are not changed.
- 2026-12-22: Reservation expiry (PR #69 review). `PENDING` investments reserve capacity for 30 minutes (new section 2.4). `InvestmentView` gains `expiresAt`; commit can return 409 `RESERVATION_EXPIRED`; cancelling an expired reservation returns 200. All funding state changes take the project lock. The state machine and database schema are unchanged.
