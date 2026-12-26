# XRPL anchor attempt persistence

Each attempt records one signed Testnet AccountSet transaction. The audit hash comes from the linked audit record, whose hash the M5 service treats as immutable. The restricted foreign key preserves attempt history. Keep the signed blob internal because a party holding it can relay it while it is valid. Persist only the enumerated error categories. Keep raw exceptions, RPC responses and signed blobs out of application logs.

## Deploy and enable

1. Confirm the target PostgreSQL database and back it up. Keep `XRPL_WORKER_ENABLED=false`
   before applying migrations. Run `npx prisma migrate status` against the intended connection
   using the application's private environment configuration.
2. Run `npm run db:deploy` from the backend root. The five Sprint 1 migrations precede
   `20261222090151_m5_xrpl_anchor_attempts`. The additive migration creates the attempt
   enums, table, and constraints and adds a pending-work index. It preserves existing audit rows
   and their metadata. Allow for database locks while the indexes are created.
3. Run `npm run db:generate` and build or restart the backend with the worker still disabled.
   Check health, the public verification endpoint and the regulator dashboard.
4. In private runtime configuration set `XRPL_NETWORK_URL=wss://s.altnet.rippletest.net:51233`
   and inject `XRPL_WALLET_SEED` for a funded, dedicated Testnet wallet. Keep that wallet
   exclusive to workers sharing this database. Do not share it with scripts, another deployment,
   or anyone sending transactions independently. Optionally set
   `XRPL_RECONCILIATION_URL=wss://clio.altnet.rippletest.net:51233/` for read-only fallback.
5. After approval, set `XRPL_WORKER_ENABLED=true` and restart. Existing and new pending audit
   entries are eligible automatically, including a seeded genesis event if present. Enabling
   the worker can submit the stored backlog and consume Testnet XRP fees.

If processing needs to pause, set the flag to false and restart gracefully. Preserve attempt
history and reservations. The migration uses Prisma's checked-in SQL and has no automatic down
migration. If database recovery is needed after dispatch, preserve the current attempt table and
reconcile saved hashes before re-enabling a worker against restored data. A database restore
cannot undo Testnet transactions. Keep the seed, private keys, connection strings, and signed
transaction blobs out of source control, command output, logs and support artifacts.

## Verify a stored anchor

1. Call `GET /api/audit/verify/<audit-hash>`. Expect `pending` with null transaction metadata
   before validation, then `anchored` with the hash, decimal string ledger index and ledger
   close time. The public response examples are in the [M5 contract](../../../contracts/m5-audit.md).
2. Open the returned hash in the XRPL Testnet Explorer. Check `AccountSet`, the funded public
   account, validated `tesSUCCESS`, the ledger index and the decoded `planttrust/audit-hash`
   memo. The memo data must match the public audit hash.
3. As a regulator, open the dashboard and confirm the corresponding recent event shows its
   stored status and, once anchored, a Testnet Explorer link.

The two controlled smoke-test transactions both validated:

- [Phase 4C direct Testnet anchor](https://testnet.xrpl.org/transactions/D4D80EFAA0A980081AEBF22AEA9D544736B33EFD5FAA5E431B57DB46315E8055)
- [Phase 4E automatic Clio fallback](https://testnet.xrpl.org/transactions/7F5844478E1857525607EA5C0AD75DA493D10F203ACD9C9105138B2008F09012)
  used one physical submission. The fallback, validated database state and public response
  passed. The overall checklist failed because the temporary harness rejected the SDK ping
  heartbeat before recording the original per-client shutdown assertions. A separate
  read-only diagnostic confirmed clean closure of both endpoints.

## Worker cycles and ownership

The worker runs one action per cycle. Preparation signs and commits the attempt in PostgreSQL. A later cycle loads that attempt, reconciles the stored hash and can dispatch only the exact stored blob. After a crash before or after sending, a still-prepared attempt goes through lookup first. If lookup is inconclusive, it can resend the same blob. A submit acknowledgment remains provisional. Validated success updates the attempt and the audit atomically. Validated failure and proven expiry free the wallet and audit reservations and leave the audit pending for retry.

Every cycle takes the same nonblocking, transaction-scoped PostgreSQL advisory lock for this deployment's Testnet queue. It serializes preparation, reconciliation, and dispatch across processes and deliberately allows only one in-flight anchor for the deployment. The partial unique indexes independently reserve the wallet and audit event. An unresolved attempt takes priority even while its next action is in the future. When the queue has no unresolved attempt, the worker picks the oldest eligible pending audit, with the audit ID as a tie-breaker.

The dispatch ownership check runs on the same PostgreSQL transaction after Testnet verification, immediately before sending. Losing the session or transaction before that check aborts dispatch. PostgreSQL cannot atomically fence a WebSocket send that has already passed that check. Recovery always uses the committed hash and the same signed blob, and it can sign a replacement only after final evidence. XRPL applies a signed blob at most once for its account sequence. [XRPL submission reference](https://xrpl.org/docs/references/http-websocket-apis/public-api-methods/transaction-methods/submit)

Uncertain network outcomes retry with persisted delays from five seconds to two minutes. Validated failed or expired attempts cool down for 30 seconds before the audit can be prepared again. Preparation or database failures before a durable attempt use the same bounded backoff in the worker loop. The worker can be started and stopped explicitly. Stop cancels the next tick, waits for the active cycle, and closes both initialized XRPL connections. Missing configuration leaves the worker idle and makes no database or XRPL calls.

## Reconciliation endpoints

The primary Testnet endpoint in XRPL_NETWORK_URL handles preparation, signing through the configured wallet, submission, and the first outcome lookup. Set the optional XRPL_RECONCILIATION_URL to wss://clio.altnet.rippletest.net:51233/ to enable the separately allowlisted Ripple Clio connection. A blank value keeps primary-only reconciliation. The worker still requires its explicit enable flag and a Testnet wallet.

The fallback opens only when the primary outcome is unknown, including a dropped connection, timeout, or incomplete transaction search. It can only verify network identity and look up the persisted transaction. It never loads a wallet or prepares or submits a transaction. For identity verification, it uses Clio's documented server_state forwarding request with ledger_index set to current, and requires numeric network ID 1 before querying a transaction. Both connections use bounded SDK timeouts. A worker cycle can still time out if multiple requests or reconnects stall. [XRPL public servers](https://xrpl.org/docs/tutorials/public-servers) [XRPL server state](https://xrpl.org/docs/references/http-websocket-apis/public-api-methods/server-info-methods/server_state)

A validated lookup from either endpoint must match the hash, account, AccountSet type, single audit memo, ledger range, and valid close time. The primary's final outcome skips the fallback. A claimed validated response from the primary with incomplete or mismatched evidence prevents automatic finalization through fallback. A primary sighting of the exact unvalidated transaction permits fallback confirmation but blocks fallback expiry. Incomplete search results are never combined. Public Testnet history availability is best effort, so a prolonged gap can hold the queue.

The server logs a structured warning after an unresolved attempt has been open for five minutes and at most once every five minutes per worker process. The threshold allows ordinary retries to settle, and the cooldown caps noise during an extended outage. The warning is emitted after a retry update commits and contains the attempt ID, state, age, sanitized category, last reconciliation source, and next retry time and delay. A restart resets the process-local cooldown. The retry schedule and age still come from the persisted attempt.

The worker also logs a structured warning on the first `database_unavailable` or
`prepare_unavailable` cycle. Each category has its own five-minute cooldown per process.
Warnings include only the category and the scheduled retry delay, with no raw errors or
connection details.

## Integration tests

The normal `npm test` command runs both M5 integration suites on the same
`planttrust_test` database used by CI. Each suite creates and drops a private schema,
so the test role needs permission to create schemas. The worker suite scopes session
termination to the tagged connections for its own schema. The persistence suite applies
the M5 Sprint 1 and Sprint 2 SQL around the baseline fixture to verify data preservation.
No separate PostgreSQL instance or M5 environment flags are required.

## Expiry evidence

A lookup supplies the exact transaction hash and the stored inclusive ledger bounds. Expiry requires a verified Testnet server to report a validated ledger beyond LastLedgerSequence, and the correlated Rippled error must report `txnNotFound` with `searched_all: true` and echo the exact lookup. Persistence checks the evidence against both stored bounds. Unverified expiry assertions, timeouts, missing or incomplete coverage, and malformed replies leave the attempt reserved. An endpoint missing the required ledger history can therefore block this queue until authoritative evidence becomes available. [XRPL transaction lookup](https://xrpl.org/docs/references/http-websocket-apis/public-api-methods/transaction-methods/tx) [Reliable transaction submission](https://xrpl.org/docs/concepts/transactions/reliable-transaction-submission)

PostgreSQL CHECK constraints and partial indexes are part of the checked-in migration. Schema tooling must preserve them.
