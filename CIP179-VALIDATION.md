# CIP-179 chain-integrity repairs

Use the committed npm lockfile and Node 22.12 or newer. Local validation used
Node 22.23.2. The Dockerfile now installs that same lock and preserves the generated
Prisma client and Puppeteer browser when pruning development dependencies.

```sh
npm ci
npx prisma generate
npm run build
npx jest --runInBand --testMatch="**/*.test.ts" --forceExit
npm run test:cip179
```

`npm run test:validation` runs the link/conversion suite and the Vitest pipeline,
native-CBOR and migration suites. Pipeline tests use real services and the pinned
CIP package with simulated database/provider boundaries. Native tests separately
decode independent CSL-signed CBOR and exercise exact integers, hash integrity,
address filtering and membership order. The migration tests execute PostgreSQL
SQL in PGlite against representative existing tables. Rehearse the full migration history
on a fresh database copy as well. Standard endpoint tests bind local ports
with cron disabled. No live wallet or chain transaction is involved.

## Behavioral changes

- Native `/tx_cbor` decoding preserves integers, bytes and map keys, and checks the
  transaction body hash and auxiliary-data hash. Missing provider data and storage
  failures suspend finalization rather than becoming terminal malformed payloads.
- Transactions in the same block with a cached proof reuse their native data.
  Re-included transactions refresh their position and proof. A fixed scan
  watermark and stable ordering bound the scan, and a surviving block checkpoint
  is required before pruning rolled-back rows. Derived artifacts can be reused
  after an unchanged successful scan if the previous checkpoint still exists.
  Readers withhold them while sync is running or has not completed successfully.
- DRep registration and Stakeholder registration/delegation are checked at both
  response inclusion and end_epoch, before latest-valid-response deduplication.
  Eligible zero-weight credentials remain eligible. Missing or ambiguous history
  keeps finalization pending.
- Governance links use the persisted on-chain URL/hash, verified raw document
  bytes and a supported inline CIP-108 body context. Missing mechanism-B proposal
  or anchor data remains unresolved. HTTPS connection addresses and redirects are
  restricted to public destinations; bodies and request durations are bounded.
- Survey references are uint16-bounded and indexed. Owner-proven cancellation
  remains cancelled after the deadline. The normal validation command runs tests.

## Deployment and recovery

1. Back up the database and verify migration history on a disposable copy.
   This branch replaces the unpublished destructive draft migration with
   `20260712170001_cip179_v5_additive`. It preserves all vote epochs and
   legacy fields for rollback. If a database already ran the draft
   `20260712170000_cip179_v5`, reconcile that history separately before
   proceeding. This branch targets the existing main schema.
2. Apply `20260908000000_cip179_chain_integrity`. It adds proposal anchor fields,
   block identity and indexed survey references, clears only derived CIP artifacts,
   and marks CIP sync incomplete. Ordinary proposal and raw transaction rows remain.
3. Run `npx prisma migrate deploy` before deploying the API. The workflow
   deploys on pushes to main. Leave the GitHub Actions variable
   `ENABLE_CIP179_SYNC` unset during migration and backfill. On a built copy
   targeting the correct database and network, preview `npm run backfill:cip179`
   and apply with `npm run backfill:cip179 -- --apply`. Repeat the preview
   to confirm zero changes and zero unresolved proposals. Ordinary bulk sync
   skips completed actions. Trigger an authenticated POST to
   `/data/trigger-cip179-sync` and verify `complete: true` and the survey
   endpoints before enabling the new schedule. An HTTP 200 alone is insufficient.
   Set `DISABLE_GITHUB_CRON=true` to pause only the local GitHub jobs.
   Paused Cloud Scheduler jobs remain paused on redeploy.
4. Set `CIP179_NETWORK` to `mainnet`, `preprod` or `preview` and point
   `KOIOS_BASE_URL` to the same network. Custom Koios hosts require an explicit
   network. Preview uses 86400-second epochs; mainnet/preprod use 432000.
   The selected provider must support native `/tx_cbor` and lifecycle endpoints.
5. Set `CIP179_SINCE_ISO` early enough to include all relevant definitions,
   responses and cancellations (default June 1, 2026 UTC). The current full scan
   stops at 50000 rows and reports partial, never complete, at that bound.
   Request batches respect the existing configured Koios body-size limit.
6. Keep the default strict sync lock enabled. Sync uses a 12-minute work budget
   inside its 15-minute lease. This is not a fencing-token protocol: multiple
   workers, long database stalls and lease expiry need separate fault testing.
   Run a single CIP sync worker during the deployment validation period.

Coordinate the frontend and API rollout. Test Preview submission,
indexing, expiry, cancellation and rollback/re-inclusion. Keep the legacy columns through the rollback window.
Revert application revisions together if necessary. Do not reapply draft SQL.

## Explicit scope and remaining checks

Public artifact roles are DRep, Stakeholder and Keyholder under CGov's application
ruleset. Custom and sealed aggregation, SPO/CC artifacts, general remote/compound
JSON-LD contexts and CIP-108 author-witness verification remain unsupported.
Link validation accepts the inline profile produced by these authoring tools;
unsupported context coercion is rejected rather than interpreted approximately.

Native-script reference resolution and timelock behavior have not been validated
against ledger acceptance. Before each rollout verify the full migration history, Docker runtime and provider
responses. Multi-worker and large-history fault testing remain open. Survey reads are indexed but not paginated within an
individual survey. The work-budget mechanism does not replace lease renewal or
strict fencing under arbitrarily delayed database operations.

The newly introduced Evolution/Undici path is overridden to patched 7.29.1.
The final npm audit still reports pre-existing dependency advisories; broad Mesh,
Puppeteer and other dependency upgrades require their own reachability review
and regression testing. Do not interpret passing CIP tests as absence of all
security issues in the complete application.
