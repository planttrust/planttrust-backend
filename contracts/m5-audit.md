# Contract: m5-audit

**Owner:** Mirath · **Last updated:** 2026-12-22

## Exported functions (for other modules)

Other modules import these only from `src/modules/m5-audit/m5.service.ts`.

### `auditService.anchor(type: AnchorType, refId: string, data: unknown): Promise<AnchorReceipt>`

- **What it does:** Computes and records the SHA-256 hash of an audit event for eventual anchoring on XRPL Testnet.
- **Called by:** M1, M2, M3 and M4.
- **Status:** The call persists the canonical event hash in PostgreSQL and returns without waiting for XRPL. New records start as `pending` with `txHash: null`. The worker processes both existing and new pending rows when enabled. The receipt uses the stored UUID as `anchorId`.
- **Returns:** `{ anchorId, hash, status: 'pending' | 'anchored', txHash: string | null }`
- **Signature:** Remains unchanged.

### AnchorType — agreed event contract

| Event                  | Sender  | When it fires                                                  | refId              |
| ---------------------- | ------- | -------------------------------------------------------------- | ------------------ |
| `PROJECT_REGISTERED`   | M4      | Project registration, Sprint 1                                 | projectId          |
| `DOCUMENT_UPLOADED`    | M1 / M4 | User document or land document uploaded                        | docId / documentId |
| `KYC_DECISION`         | M1      | KYC decision, Sprint 3                                         | userId             |
| `INVESTMENT_CREATED`   | M2      | Investment and PENDING escrow created                          | investmentId       |
| `ESCROW_STATE_CHANGED` | M2      | Escrow transitions to COMMITTED, LOCKED, RELEASED or CANCELLED | transitionId       |
| `OWNERSHIP_TRANSFER`   | M2      | P2P ownership transfer committed                               | transferId         |
| `PROGRESS_REPORT`      | M4      | Progress report submitted, Sprints 3–4                         | progressReportId   |
| `CERTIFICATE`          | M1      | Certificate issued, Sprint 4                                   | certificateId      |
| `SCAM_FLAG`            | M3      | Medium/high flag raised or flag cleared by an admin            | riskFlagId         |

The M2 events `INVESTMENT_FUNDED` and `ESCROW_RELEASED` are replaced by `INVESTMENT_CREATED` and `ESCROW_STATE_CHANGED`.

`CERTIFICATE` is owned by M1, not M4. `DOCUMENT_UPLOADED` is shared by M1 and M4.

### Event payloads

The following fields describe the data each sending module passes to `anchor()`. No raw documents, file contents, names, addresses, raw GPS coordinates or other personal details should be included.

**M1 — User Management**

`DOCUMENT_UPLOADED`

- `refId`: `docId`
- `data`: `{ userId, docType, fileHash }`

`KYC_DECISION`

- `refId`: `userId`
- `data`: `{ docId, decision, reviewedBy }`

`CERTIFICATE`

- `refId`: `certificateId`
- `data`: `{ companyId, certificateHash, issuedAt }`

**M2 — Marketplace and Escrow**

`INVESTMENT_CREATED`

- `refId`: `investmentId`
- `data`: `{ investorId, projectId, amount, trustIndexSnapshot }`
- Sent when the investment and its PENDING escrow are created.

`ESCROW_STATE_CHANGED`

- `refId`: `transitionId` (the escrow transition row ID)
- `data`: `{ escrowId, investmentId, projectId, from, to, actor, reason, transitionHash }`
- Sent for later transitions to COMMITTED, LOCKED, RELEASED and CANCELLED.
- The initial PENDING state is covered by `INVESTMENT_CREATED`, avoiding a duplicate event at creation.

`OWNERSHIP_TRANSFER`

- `refId`: `transferId`
- `data`: `{ investmentId, fromInvestorId, toInvestorId, amount }`
- Sent when a P2P transfer is committed.

M2 calls `anchor()` after the relevant database transaction commits, not inside that transaction. Minting is handled separately through `auditService.mint()`.

**M3 — AI and Scam Detection**

`SCAM_FLAG`

- `refId`: `riskFlagId` (the risk flag's own ID)
- `data`:
  - `projectId`
  - `status: 'raised' | 'cleared'`
  - `level: 'low' | 'medium' | 'high'`
  - `reasons: string[]`
  - `source: 'auto' | 'user_report' | 'admin'`
  - `flaggedAt`

Only M3 anchors this event. It is emitted when a medium/high flag is raised or an admin clears a flag, not on every low-risk check. M2 must not anchor the same flag again after `riskCheck()`.

`SCAM_REPORT` is not required for Sprint 1.

**M4 — Company Portal and Geofencing**

`PROJECT_REGISTERED` — Sprint 1

- `refId`: `projectId`
- `data`:
  - `projectId: string`
  - `companyId: string`
  - `polygonHash: string`
  - `areaHectares: string` (plain decimal with exactly 4 decimal places)
  - `fundingGoal: string` (LKR as a plain decimal with exactly 2 decimal places)
  - `documentHashes: string[]` (sort in ascending lexicographical order before calling `auditService.anchor()`)
  - `registeredAt: string` (ISO 8601)

`PROGRESS_REPORT` — Sprints 3–4

- `refId`: `progressReportId`
- `data`:
  - `progressReportId: string`
  - `projectId: string`
  - `milestoneId: string`
  - `photoHashes: string[]`
  - `gpsVerified: boolean`
  - `submittedAt: string` (ISO 8601)

`DOCUMENT_UPLOADED` — Land documents, Sprint 1

- `refId`: `documentId`
- `data`:
  - `documentId: string`
  - `projectId: string`
  - `companyId: string`
  - `documentType: 'LAND_DEED' | 'SURVEY_PLAN' | 'OTHER'`
  - `fileHash: string`
  - `uploadedAt: string` (ISO 8601)

M4 sends hashes rather than raw land boundaries, documents or photographs. SHA-256 hashes are lowercase hexadecimal strings.

### Deterministic hashing rules

- Hash the event envelope containing `type`, `refId` and `data`.
- Use one deterministic JSON serialization format across all modules.
- Sort object keys alphabetically, including keys inside nested objects.
- Represent dates as ISO 8601 strings.
- Represent SHA-256 hashes as lowercase hexadecimal strings.
- The same canonical event content must produce the same SHA-256 hash.
- Arrays preserve their defined order; producers must use a consistent order where array ordering is not meaningful.
- Prisma Decimal values are represented as exact plain decimal strings. JavaScript numbers remain JSON numbers.

### Anchor IDs, failures and retries

- Each stored audit event must have a unique persistent `anchorId`, separate from its SHA-256 content hash.
- Repeated delivery of the same logical event should not create duplicate audit records.
- If XRPL anchoring fails or is temporarily unavailable, an already persisted audit event remains `pending` and is retried later.
- Temporary XRPL failures should not cause an otherwise successful business request to fail.
- Identical canonical hashes share a single stored row and receipt, including when delivered concurrently.
- Hashing or database failures reject the call. The worker retries separately. Unknown outcomes retain the existing attempt until validated evidence or proven expiry permits resolution.

### `auditService.mint(investorId: string, projectId: string, stake: number, escrowRef: string): Promise<MintReceipt>`

- **What it does:** Mints the investor's NFT for a funded investment.
- **Called by:** M2.
- **Status:** Stub until Sprint 4.
- **Returns:** `{ nftId, txHash, investorId, projectId, stake, escrowRef }`

### `trustIndexService.get(companyId: string)` / `trustIndexService.recalculate(companyId: string): Promise<TrustIndex>`

- **What it does:** Retrieves or recalculates a company's Trust Index.
- **Called by:** M2 (ranking), M3 (assistant).
- **Status:** Stub returning score 50 until Sprint 3.
- **Returns:** `{ companyId, score (0–100), components, updatedAt }`
- When the service reads real Trust Index rows, convert Prisma Decimal scores and any exposed weights to JavaScript numbers at the service or API boundary. The Sprint 1 response shape stays the same.

## HTTP routes (for the frontend)

Base path: `/api/audit`

| Method | Path                | Auth / role | Request body | Response                 |
| ------ | ------------------- | ----------- | ------------ | ------------------------ |
| GET    | `/health`           | None        | –            | `200 { module, status }` |
| GET    | `/verify/:hash`     | Public      | –            | `200 AuditVerification`  |
| GET    | `/dashboard`        | Regulator   | –            | `200 DashboardSummary`   |
| GET    | `/dashboard/events` | Regulator   | –            | `200 AuditEvent[]`       |

### `GET /verify/:hash`

Looks up the canonical hash in PostgreSQL and returns the stored anchoring evidence. `pending`
indicates an event awaiting validated success. `anchored` includes the ledger metadata stored by
the worker after validation. Use the Testnet Explorer to verify the transaction independently.

```ts
interface AuditVerification {
  hash: string;
  status: 'pending' | 'anchored';
  txHash: string | null;
  ledgerIndex: string | null; // Base-10 string to preserve BigInt precision
  anchoredAt: string | null; // ISO 8601 timestamp
}
```

- `400 VALIDATION_ERROR` if `hash` is not exactly 64 lowercase hexadecimal characters.
- `404 NOT_FOUND` if no record matches a valid hash.

Pending response example:

```json
{
  "hash": "64063cf17532539d84715dabf735851b0de27c38bcc88fd7ec99fdce9f697522",
  "status": "pending",
  "txHash": null,
  "ledgerIndex": null,
  "anchoredAt": null
}
```

Anchored response example from the isolated Testnet smoke test:

```json
{
  "hash": "64063cf17532539d84715dabf735851b0de27c38bcc88fd7ec99fdce9f697522",
  "status": "anchored",
  "txHash": "7F5844478E1857525607EA5C0AD75DA493D10F203ACD9C9105138B2008F09012",
  "ledgerIndex": "701028",
  "anchoredAt": "2026-12-22T12:49:20.000Z"
}
```

### `GET /dashboard`

```ts
interface DashboardSummary {
  anchoredEvents: number;
  pendingAnchors: number;
  companies: TrustIndex[];
}
```

`anchoredEvents` and `pendingAnchors` count all audit rows with their respective status, including
`GENESIS` if present. An empty audit table gives zero for both counts. `companies` is an empty array
until Trust Index calculation in Sprint 3.

- `401 UNAUTHORIZED` if credentials are missing or invalid.
- `403 FORBIDDEN` if the authenticated user lacks the regulator role.

### `GET /dashboard/events`

Requires the regulator role. Returns up to 20 recent audit events, newest first by creation time
and ID. Each array item has the public verification fields plus `type: string` and
`createdAt: string` (ISO 8601). Returns an empty array when there are no events.
Pending events have null transaction metadata. The route exposes no event payloads or reference IDs.
The same 401 and 403 rules as the summary apply.

Planned: `GET /trust-index/:companyId` (public) in Sprint 3 and `GET /proof/:hash` in Sprint 4.

## Database tables (owned by this module)

The models are defined in `prisma/schema/m5-audit.prisma`.

| Prisma model          | PostgreSQL table         | Purpose, constraints and relationships                                                                                                                                                                                                                                                                                                  |
| --------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AuditTrail`          | `audit_trails`           | Stores the canonical hash, event type, reference ID, status and optional XRPL metadata. The UUID is the anchor ID. The hash is unique, and `refId` and `status` are indexed. A record can belong to one Merkle batch, and each assigned `leafIndex` is unique within that batch. The relation restricts deletion of referenced batches. |
| `XrplAnchorAttempt`   | `xrpl_anchor_attempts`   | Stores a signed transaction and its retry and validation state. The restricted audit foreign key preserves history. Unique indexes reserve the audit event and wallet while the outcome is unresolved.                                                                                                                                  |
| `MerkleBatch`         | `merkle_batches`         | Stores a Merkle root, leaf count, status and optional XRPL metadata. The status is indexed. One batch can contain many audit records, ordered by their leaf positions. Persisting batches is future work.                                                                                                                               |
| `TrustIndex`          | `trust_indexes`          | Stores one current score per company. The unique `companyId` is a logical reference to M1, with no cross-module foreign key. An index can have many components.                                                                                                                                                                         |
| `TrustIndexComponent` | `trust_index_components` | Stores each component's name, Decimal score and Decimal weight. Names are unique within a Trust Index. Components are deleted when their parent index is deleted.                                                                                                                                                                       |

### Genesis seed

The shared seed runs M5 after the existing M4 and M3 steps. The internal event type is
`GENESIS`, the fixed `refId` is `planttrust-genesis`, and the immutable payload is
`{ version: 1 }`. The seed hashes this envelope using the same canonical hashing rules
as other audit events, excluding generated IDs and timestamps. Only the hash and event
metadata are persisted.

The seed inserts a `pending` row with null `txHash`, `ledgerIndex` and `anchoredAt`, using
the unique hash to skip duplicate inserts. Reruns preserve the existing UUID, status and
anchoring metadata. `GENESIS` is reserved for internal seeding and stays outside the public
`AnchorType`.

## Change log

- **2026-11-19:** Created from the Week 0 scaffold stubs.
- **2026-11-23:** Documented M1–M4 event ownership and payloads, proposed M2 event replacements, deterministic hashing, unique IDs and pending/retry behavior. Implementation remains for Sprint 1.
- **2026-11-29:** Documented Sprint 1 audit verification and regulator dashboard responses, canonical hashing and audit persistence.
- **2026-11-30:** Documented the M5 database tables, internal genesis seeding and future Trust Index numeric serialization.
- **2026-12-06:** Specified fixed-scale decimal strings and ascending document hash order for `PROJECT_REGISTERED`.

- **2026-12-22:** Documented asynchronous Testnet anchoring, verification examples and the regulator recent-events route.

See the [XRPL worker runbook](../src/modules/m5-audit/xrpl-persistence.md) for setup, migration, verification and recovery.
