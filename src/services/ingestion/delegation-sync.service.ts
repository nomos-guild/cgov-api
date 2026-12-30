/**
 * Delegation Sync Service
 *
 * Handles stake address delegation tracking and change log.
 * - syncDrepDelegationChanges: Syncs delegation states and change log
 */

import {
  accountEvidence,
  assessDelegationCoverage,
  conflictsWithRegistration,
  corroboratesExit,
  registrationHistory,
} from "./delegation-reconciliation";
import { Prisma, type StakeDelegationSyncState, type SyncStatus } from "@prisma/client";
import {
  getAccountInfoBatch,
  getAccountUpdateHistoryBatch,
  getTxInfoBatch,
  listAllDrepDelegators,
} from "../governanceProvider";
import type {
  KoiosAccountInfo,
  KoiosDrepDelegator,
  KoiosAccountUpdateHistoryEntry,
  KoiosTxInfo,
} from "../../types/koios.types";
import { processInParallel } from "./parallel";
import {
  DREP_DELEGATION_SYNC_CONCURRENCY,
  DREP_DELEGATION_SHARD_COUNT,
  DREP_DELEGATION_ACCOUNT_INFO_MAX_STAKES_PER_RUN,
  DREP_DELEGATION_FULL_ALL_DREPS_MIN_INTERVAL_DAYS,
  STAKE_DELEGATION_SYNC_STATE_ID,
  DREP_DELEGATION_BACKFILL_JOB_NAME,
  FORCE_DREP_DELEGATION_BACKFILL_JOB_NAME,
  DREP_DELEGATION_PHASE3_JOB_NAME,
  KOIOS_ACCOUNT_UPDATE_HISTORY_BATCH_SIZE,
  chunkArray,
  getKoiosCurrentEpoch,
} from "./sync-utils";
import { getBoundedIntEnv } from "./syncLock";
import {
  syncAllDrepsInventory,
  ensureDrepsExist,
  isCardanoAlwaysDelegationDrepId,
  CARDANO_ALWAYS_DELEGATION_DREP_IDS,
  refreshDrepDelegatorCountsForDrepIds,
} from "./drep-sync.service";
import {
  releaseDelegationWriterLock,
  tryAcquireDelegationWriterLock,
} from "./delegation-writer-lock";
import { logIntegrityEvent } from "./integrityMetrics";
import { withIngestionDbWrite } from "./dbSession";

function batchPayloadCount(result: unknown): number {
  if (result && typeof result === "object" && "count" in result) {
    const value = (result as { count: unknown }).count;
    return typeof value === "number" ? value : 0;
  }
  return 0;
}

const KOIOS_HEAVY_DREP_DELEGATORS_LANE_JOB_NAME =
  "koios-heavy-drep-delegators-lane";
const DELEGATION_FULL_SCAN_WINDOW_JOB_NAME =
  "drep-delegation-full-scan-window";
const DELEGATION_CLEAR_GUARD_JOB_NAME = "drep-delegation-clear-guard";
const HEAVY_LANE_LOCK_TTL_MS = 2 * 60 * 60 * 1000;

// ============================================================
// Result Types
// ============================================================

export interface SyncDrepDelegationChangesResult {
  currentEpoch: number;
  lastProcessedEpoch: number;
  maxDelegationEpoch: number;
  drepsProcessed: number;
  delegatorsProcessed: number;
  statesUpdated: number;
  changesInserted: number;
  clearsBlocked?: boolean;
  deferredConflicts?: number;
  failed: Array<{ drepId: string; error: string }>;
  skipped?: boolean;
  skipReason?: string;
}

// ============================================================
// Private Helpers
// ============================================================

async function fetchDelegatorsForDrep(drepId: string): Promise<KoiosDrepDelegator[]> {
  return listAllDrepDelegators({
    drepId,
    source: "ingestion.delegation-sync.fetch-delegators",
  });
}

function extractDelegatedDrepId(entry: KoiosAccountUpdateHistoryEntry): string | null {
  return (
    entry.delegated_drep ??
    entry.drep_id ??
    entry.drep ??
    entry.info?.delegated_drep ??
    entry.info?.drep_id ??
    entry.info?.drep ??
    null
  );
}

function sortAccountUpdates(
  entries: KoiosAccountUpdateHistoryEntry[]
): KoiosAccountUpdateHistoryEntry[] {
  return [...entries].sort((a, b) => {
    const epochA = a.epoch_no ?? -1;
    const epochB = b.epoch_no ?? -1;
    if (epochA !== epochB) return epochA - epochB;
    const slotA = a.epoch_slot ?? -1;
    const slotB = b.epoch_slot ?? -1;
    if (slotA !== slotB) return slotA - slotB;
    const absA = a.absolute_slot ?? -1;
    const absB = b.absolute_slot ?? -1;
    if (absA !== absB) return absA - absB;
    const timeA = a.block_time ?? -1;
    const timeB = b.block_time ?? -1;
    return timeA - timeB;
  });
}

type DelegatorCandidate = { drepId: string; delegator: KoiosDrepDelegator };

function resolveConflictWithHistory(
  candidates: DelegatorCandidate[],
  historyEntries: KoiosAccountUpdateHistoryEntry[] | undefined
): DelegatorCandidate | null {
  if (!historyEntries || historyEntries.length === 0) return null;
  const latestDelegation = sortAccountUpdates(historyEntries)
    .filter((entry) => entry?.action_type?.includes("delegation_drep"))
    .at(-1);
  const delegatedDrepId = latestDelegation
    ? extractDelegatedDrepId(latestDelegation)
    : null;
  if (!delegatedDrepId || latestDelegation?.epoch_no == null ||
      candidates.some(c => (c.delegator.epoch_no ?? -1) > latestDelegation.epoch_no!)) return null;
  return candidates.find((candidate) => candidate.drepId === delegatedDrepId) ?? null;
}

function buildDrepChangeLogForStake(
  stakeAddress: string,
  stakeEntries: KoiosAccountUpdateHistoryEntry[],
  options?: { txHashToDrepId?: Map<string, string> }
): {
  changes: Array<{
    stakeAddress: string;
    fromDrepId: string;      // "" = no previous DRep (sentinel)
    toDrepId: string;
    delegatedEpoch: number;  // -1 = unknown epoch (sentinel)
  }>;
  latest: { drepId: string; epochNo: number | null } | null;
} {
  const changes: Array<{
    stakeAddress: string;
    fromDrepId: string;
    toDrepId: string;
    delegatedEpoch: number;
  }> = [];

  let lastDrepId: string | null = null;
  let lastEpoch: number | null = null;
  const sorted = sortAccountUpdates(stakeEntries);
  const txHashToDrepId = options?.txHashToDrepId ?? new Map<string, string>();
  for (const entry of sorted) {
    if (!entry?.action_type?.includes("delegation_drep")) continue;
    const drepId =
      extractDelegatedDrepId(entry) ??
      (entry.tx_hash ? txHashToDrepId.get(entry.tx_hash) ?? null : null);
    if (!drepId || drepId === lastDrepId) continue;
    const delegatedEpoch =
      typeof entry.epoch_no === "number" ? entry.epoch_no : -1;
    changes.push({
      stakeAddress,
      fromDrepId: lastDrepId ?? "",  // Sentinel for no previous DRep
      toDrepId: drepId,
      delegatedEpoch,
    });
    lastDrepId = drepId;
    lastEpoch = typeof entry.epoch_no === "number" ? entry.epoch_no : null;
  }

  return {
    changes,
    latest: lastDrepId ? { drepId: lastDrepId, epochNo: lastEpoch } : null,
  };
}

async function fetchAccountUpdateHistoryForStakes(
  stakeAddresses: string[]
): Promise<Map<string, KoiosAccountUpdateHistoryEntry[]>> {
  const result = new Map<string, KoiosAccountUpdateHistoryEntry[]>();
  if (stakeAddresses.length === 0) return result;

  const rows = await getAccountUpdateHistoryBatch(stakeAddresses, {
    source: "ingestion.delegation-sync.account-update-history",
  });

  for (const row of rows) {
    const stakeAddress = row?.stake_address;
    if (typeof stakeAddress !== "string" || !stakeAddress) continue;
    const existing = result.get(stakeAddress);
    if (existing) existing.push(row);
    else result.set(stakeAddress, [row]);
  }

  return result;
}

function extractVoteDelegationDrepIdFromTxInfo(
  tx: KoiosTxInfo,
  stakeAddress: string
): string | null {
  const certs = tx?.certificates ?? [];
  if (!Array.isArray(certs) || certs.length === 0) return null;

  for (const cert of certs) {
    const type = (cert as any)?.type as unknown;
    if (typeof type !== "string") continue;
    if (!type.toLowerCase().includes("vote_delegation")) continue;

    const info = (cert as any)?.info as any;
    if (!info || typeof info !== "object") continue;

    // Koios uses `stake_address` in certificate info for vote delegation.
    const certStake =
      (info.stake_address as unknown) ?? (info.stake_addr as unknown);
    if (typeof certStake === "string" && certStake && certStake !== stakeAddress) {
      continue;
    }

    const direct =
      (info.drep_id as unknown) ??
      (info.delegated_drep as unknown) ??
      (info.drep as unknown);
    if (typeof direct === "string" && direct) return direct;

    // Fallback: search all string fields for a plausible DRep identifier.
    for (const value of Object.values(info)) {
      if (typeof value === "string" && value) {
        if (value.startsWith("drep")) return value;
      }
    }
  }

  return null;
}

async function fetchTxInfoByHashes(txHashes: string[]): Promise<KoiosTxInfo[]> {
  if (txHashes.length === 0) return [];

  return getTxInfoBatch(txHashes, {
    includeInputs: false,
    includeMetadata: false,
    includeAssets: false,
    includeWithdrawals: false,
    includeCerts: true,
    includeScripts: false,
    includeBytecode: false,
    source: "ingestion.delegation-sync.tx-info",
  });
}

async function updateStakeDelegationStateBatch(
  prisma: Prisma.TransactionClient,
  rows: Array<{
    previousDrep: string | null;
    stakeAddress: string;
    drepId: string;
    amount: bigint;
    delegatedEpoch: number | null;
  }>
): Promise<number> {
  if (rows.length === 0) return 0;

  return withIngestionDbWrite(
    prisma,
    "delegation-sync.stakeDelegationState.batch-update-raw",
    async () => {
      const values = Prisma.join(
        rows.map((row) =>
          Prisma.sql`(${row.stakeAddress}, ${row.drepId}, ${row.amount}, ${row.delegatedEpoch}::int, ${row.previousDrep}::text)`
        )
      );

      const updated = await prisma.$executeRaw`
    UPDATE "stake_delegation_state" AS s
    SET
      "drep_id" = v."drep_id",
      "amount" = v."amount",
      "delegated_epoch_no" = v."delegated_epoch_no",
      "updated_at" = CURRENT_TIMESTAMP
    FROM (
      VALUES ${values}
    ) AS v("stake_address", "drep_id", "amount", "delegated_epoch_no", "previous_drep")
    WHERE s."stake_address" = v."stake_address"
      AND s."drep_id" IS NOT DISTINCT FROM v."previous_drep"
  `;

      return Number(updated);
    }
  );
}

async function backfillStakeDelegationHistory(
  prisma: Prisma.TransactionClient,
  stakeAddresses: string[],
  options?: { jobName?: string; displayName?: string }
): Promise<{
  changesInserted: number;
  latestByStake: Map<string, { drepId: string; epochNo: number | null }>;
}> {
  if (stakeAddresses.length === 0) {
    return { changesInserted: 0, latestByStake: new Map() };
  }

  const statusClient = prisma as Prisma.TransactionClient & {
    syncStatus: any;
    stakeDelegationChange: any;
  };

  const latestByStake = new Map<string, { drepId: string; epochNo: number | null }>();
  let changesInserted = 0;

  let cursor: string | null = null;
  let processed = 0;
  let remainingAddresses = [...stakeAddresses].sort();
  const now = new Date();
  const STATUS_UPDATE_INTERVAL = 100;
  // Cache (stakeAddress, tx_hash) -> resolved drep_id for this backfill run to reduce /tx_info calls.
  // Note: a single tx_hash can (rarely) include multiple vote_delegation certs for different stake keys.
  const txStakeDrepCache = new Map<string, string | null>();

  if (options?.jobName) {
    const status = await withIngestionDbWrite(
      prisma,
      "delegation-sync.backfill.syncStatus.upsert",
      (): Promise<SyncStatus> =>
        statusClient.syncStatus.upsert({
          where: { jobName: options.jobName },
          create: {
            jobName: options.jobName,
            displayName: options.displayName ?? options.jobName,
          },
          update: {},
        })
    );
    cursor = status.backfillCursor ?? null;
    if (cursor) {
      remainingAddresses = remainingAddresses.filter(
        (address) => address > cursor!
      );
    }
    processed = status.backfillItemsProcessed ?? 0;
    await withIngestionDbWrite(prisma, "delegation-sync.backfill.syncStatus.mark-running", () =>
      statusClient.syncStatus.update({
        where: { jobName: options.jobName },
        data: {
          backfillIsRunning: true,
          backfillStartedAt: now,
          backfillCompletedAt: null,
          backfillErrorMessage: null,
          backfillItemsTotal: remainingAddresses.length,
        },
      })
    );
  }

  let backfillError: string | null = null;
  let lastCursorUpdate: string | null = null;
  try {
    const stakeBatches = chunkArray(
      remainingAddresses,
      KOIOS_ACCOUNT_UPDATE_HISTORY_BATCH_SIZE
    );

    for (const stakeBatch of stakeBatches) {
      // Batch-fetch history for multiple stake addresses to cut request overhead.
      const historyByStake = await fetchAccountUpdateHistoryForStakes(stakeBatch);

      // Build (tx_hash -> stakeAddresses needing resolution) for this batch.
      const txHashToStakesNeeding = new Map<string, string[]>();
      const txHashesNeedingResolutionByStake = new Map<string, string[]>();
      for (const stakeAddress of stakeBatch) {
        const stakeEntries = historyByStake.get(stakeAddress) ?? [];
        const txHashesNeedingResolution = Array.from(
          new Set(
            (stakeEntries ?? [])
              .filter((e) => e?.action_type?.includes("delegation_drep"))
              .filter((e) => !extractDelegatedDrepId(e))
              .map((e) => e?.tx_hash)
              .filter((h): h is string => typeof h === "string" && h.length > 0)
          )
        );
        txHashesNeedingResolutionByStake.set(stakeAddress, txHashesNeedingResolution);

        for (const h of txHashesNeedingResolution) {
          const cacheKey = `${stakeAddress}:${h}`;
          if (txStakeDrepCache.has(cacheKey)) continue;
          const existing = txHashToStakesNeeding.get(h);
          if (existing) existing.push(stakeAddress);
          else txHashToStakesNeeding.set(h, [stakeAddress]);
        }
      }

      const missingTxHashes = Array.from(txHashToStakesNeeding.keys());
      if (missingTxHashes.length > 0) {
        const txInfos = await fetchTxInfoByHashes(missingTxHashes);
        const txInfoByHash = new Map<string, KoiosTxInfo>();
        for (const tx of txInfos) {
          if (tx?.tx_hash) txInfoByHash.set(tx.tx_hash, tx);
        }

        // Resolve and cache (stakeAddress, tx_hash) -> drep_id for this batch.
        for (const txHash of missingTxHashes) {
          const tx = txInfoByHash.get(txHash);
          const stakeList = txHashToStakesNeeding.get(txHash) ?? [];
          for (const stakeAddress of stakeList) {
            const cacheKey = `${stakeAddress}:${txHash}`;
            if (txStakeDrepCache.has(cacheKey)) continue;
            const drepId = tx ? extractVoteDelegationDrepIdFromTxInfo(tx, stakeAddress) : null;
            txStakeDrepCache.set(cacheKey, drepId);
          }
        }
      }

      // Ensure every requested hash is cached (even if null) to prevent re-fetching.
      for (const [txHash, stakeList] of txHashToStakesNeeding.entries()) {
        for (const stakeAddress of stakeList) {
          const cacheKey = `${stakeAddress}:${txHash}`;
          if (!txStakeDrepCache.has(cacheKey)) txStakeDrepCache.set(cacheKey, null);
        }
      }

      // Process stake addresses in-order (preserves cursor semantics).
      for (const stakeAddress of stakeBatch) {
        const stakeEntries = historyByStake.get(stakeAddress) ?? [];

        const txHashesNeedingResolution =
          txHashesNeedingResolutionByStake.get(stakeAddress) ?? [];

        const txHashToDrepId = new Map<string, string>();
        for (const h of txHashesNeedingResolution) {
          const resolved = txStakeDrepCache.get(`${stakeAddress}:${h}`) ?? null;
          if (typeof resolved === "string" && resolved) {
            txHashToDrepId.set(h, resolved);
          }
        }

        const { changes, latest } = buildDrepChangeLogForStake(
          stakeAddress,
          stakeEntries,
          { txHashToDrepId }
        );

        if (changes.length > 0) {
          const chunkSize = 1000;
          for (let i = 0; i < changes.length; i += chunkSize) {
            const chunk = changes.slice(i, i + chunkSize);
            const result = await withIngestionDbWrite(
              prisma,
              "delegation-sync.backfill.stakeDelegationChange.createMany",
              (): Promise<Prisma.BatchPayload> =>
                statusClient.stakeDelegationChange.createMany({
                  data: chunk,
                  skipDuplicates: true,
                })
            );
            changesInserted += result.count;
          }
        }

        if (latest) {
          latestByStake.set(stakeAddress, latest);
        }

        if (options?.jobName) {
          processed += 1;
          lastCursorUpdate = stakeAddress;
          if (processed % STATUS_UPDATE_INTERVAL === 0) {
            await withIngestionDbWrite(
              prisma,
              "delegation-sync.backfill.syncStatus.checkpoint",
              () =>
                statusClient.syncStatus.update({
                  where: { jobName: options.jobName },
                  data: {
                    backfillCursor: lastCursorUpdate,
                    backfillItemsProcessed: processed,
                  },
                })
            );
            lastCursorUpdate = null;
          }
        }
      }
    }
    if (options?.jobName && lastCursorUpdate) {
      await withIngestionDbWrite(
        prisma,
        "delegation-sync.backfill.syncStatus.checkpoint-final",
        () =>
          statusClient.syncStatus.update({
            where: { jobName: options.jobName },
            data: {
              backfillCursor: lastCursorUpdate,
              backfillItemsProcessed: processed,
            },
          })
      );
      lastCursorUpdate = null;
    }
  } catch (error: any) {
    backfillError = error?.message ?? String(error);
    if (options?.jobName) {
      await withIngestionDbWrite(prisma, "delegation-sync.backfill.syncStatus.mark-error", () =>
        statusClient.syncStatus.update({
          where: { jobName: options.jobName },
          data: {
            backfillIsRunning: false,
            backfillErrorMessage: backfillError,
          },
        })
      );
    }
    throw error;
  } finally {
    if (options?.jobName && backfillError == null) {
      await withIngestionDbWrite(prisma, "delegation-sync.backfill.syncStatus.mark-complete", () =>
        statusClient.syncStatus.update({
          where: { jobName: options.jobName },
          data: {
            backfillIsRunning: false,
            backfillCompletedAt: new Date(),
          },
        })
      );
    }
  }

  return { changesInserted, latestByStake };
}

// ============================================================
// Public API
// ============================================================

/**
 * Sync stake address delegation changes based on current DRep delegators.
 * This keeps a compact change log and a current-state table instead of per-epoch snapshots.
 *
 * Three-phase approach:
 * - Phase 1: Compare the rotating account sweep with a full or sharded DRep scan
 * - Phase 2: Identify NEW stake addresses and backfill history only for those
 * - Phase 3: Apply atomic batches and advance the scan cursor after success
 */
export async function syncDrepDelegationChanges(
  prisma: Prisma.TransactionClient
): Promise<SyncDrepDelegationChangesResult> {
  const startedAtMs = Date.now();
  const delegationClient = prisma as Prisma.TransactionClient & {
    stakeAddress: any;
    stakeDelegationState: any;
    stakeDelegationChange: any;
    stakeDelegationSyncState: any;
    delegationSyncCheckpoint: any;
  };
  const currentEpoch = await getKoiosCurrentEpoch();
  const syncState = await withIngestionDbWrite(
    prisma,
    "delegation-sync.stakeDelegationSyncState.upsert",
    (): Promise<StakeDelegationSyncState> =>
      delegationClient.stakeDelegationSyncState.upsert({
        where: { id: STAKE_DELEGATION_SYNC_STATE_ID },
        update: {},
        create: { id: STAKE_DELEGATION_SYNC_STATE_ID },
      })
  );
  const lastProcessedEpoch = syncState.lastProcessedEpoch ?? 0;

  // Force full history backfill (via env var). This is designed to be enabled temporarily.
  // When enabled, it uses a separate SyncStatus row so the force-backfill runs once and can be resumed.
  const forceBackfillEnabled = process.env.FORCE_DREP_DELEGATION_BACKFILL === "true";
  const forceBackfillStatus = forceBackfillEnabled
    ? await (prisma as any).syncStatus.findUnique({
      where: { jobName: FORCE_DREP_DELEGATION_BACKFILL_JOB_NAME },
    })
    : null;
  const shouldForceBackfill =
    forceBackfillEnabled && !forceBackfillStatus?.backfillCompletedAt;

  // Check backfill status first to determine if this is an initial backfill
  const backfillStatus = (await (prisma as any).syncStatus.findUnique({
    where: { jobName: DREP_DELEGATION_BACKFILL_JOB_NAME },
  })) as any;
  const backfillCompleted = !!backfillStatus?.backfillCompletedAt;
  const hasBackfillCheckpoint =
    !!backfillStatus?.backfillCursor && !backfillCompleted;
  // An imported DB can have a completed scan (or forced replay) but no
  // ordinary backfill status. Only bootstrap empty state or resume a real cursor.
  const shouldBackfill = hasBackfillCheckpoint || (!backfillCompleted &&
    !(await delegationClient.stakeDelegationState.findFirst({ select: { stakeAddress: true } })));

  const delegationWriterAcquired = await tryAcquireDelegationWriterLock(prisma);
  if (!delegationWriterAcquired) {
    const result = {
      currentEpoch,
      lastProcessedEpoch,
      maxDelegationEpoch: lastProcessedEpoch,
      drepsProcessed: 0,
      delegatorsProcessed: 0,
      statesUpdated: 0,
      changesInserted: 0,
      failed: [] as Array<{ drepId: string; error: string }>,
      skipped: true as const,
      skipReason: "delegation-writer-lock",
    };
    logIntegrityEvent({
      stream: "delegation",
      unit: "drep-delegation-sync",
      outcome: "skipped",
      lagSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
      partialFailures: 0,
    });
    return result;
  }

  try {
  // For initial backfill, ensure DRep inventory is complete before proceeding.
  // Check if EpochAnalyticsSync has a recent drepsSyncedAt entry.
  if (shouldBackfill || shouldForceBackfill) {
    const recentDrepSync = await (prisma as any).epochAnalyticsSync.findFirst({
      where: { drepsSyncedAt: { not: null } },
      orderBy: { epoch: "desc" },
    });

    if (!recentDrepSync) {
      console.log(
        `[DRep Delegation Sync] Initial backfill: No completed DRep inventory sync found. Syncing DReps first...`
      );
      const drepSyncResult = await syncAllDrepsInventory(prisma);
      console.log(
        `[DRep Delegation Sync] DRep inventory sync complete: koios=${drepSyncResult.koiosTotal}, created=${drepSyncResult.created}`
      );
    } else {
      console.log(
        `[DRep Delegation Sync] Initial backfill: DRep inventory confirmed synced for epoch ${recentDrepSync.epoch}`
      );
    }
  }

  // These "special" DRep options can have massive delegator sets.
  // We intentionally exclude them from stake-address delegation tracking to avoid
  // ballooning the stake address inventory; we ingest only per-epoch aggregates elsewhere.
  const excludedDrepIds = [...CARDANO_ALWAYS_DELEGATION_DREP_IDS];
  let drepRows = await prisma.drep.findMany({
    select: { drepId: true },
    where: { drepId: { notIn: excludedDrepIds } },
    orderBy: { drepId: "asc" },
  });

  // Fallback: Ensure DRep inventory exists if still empty.
  if (drepRows.length === 0) {
    await syncAllDrepsInventory(prisma);
    drepRows = await prisma.drep.findMany({
      select: { drepId: true },
      where: { drepId: { notIn: excludedDrepIds } },
      orderBy: { drepId: "asc" },
    });
  }

  const drepIds = drepRows.map((row) => row.drepId).filter(Boolean);
  if (!drepIds.length) throw new Error("Missing DRep inventory for delegation sync");

  console.log(
    `[DRep Delegation Sync] currentEpoch=${currentEpoch} lastProcessedEpoch=${lastProcessedEpoch} drepCount=${drepIds.length}`
  );

  // ============================================================
  // PHASE 1: POST /account_info (known stakes) + sharded or full GET /drep_delegators
  // ============================================================
  console.log(
    `[DRep Delegation Sync] Phase 1: account_info sweep + Koios /drep_delegators...`
  );

  await withIngestionDbWrite(
    prisma,
    "delegation-sync.checkpoint.upsert",
    () =>
      delegationClient.delegationSyncCheckpoint.upsert({
        where: { id: "default" },
        create: { id: "default" },
        update: {},
      })
  );
  const checkpointRow = await delegationClient.delegationSyncCheckpoint.findUnique({
    where: { id: "default" },
  });
  const delegatorCandidatesByStake = new Map<string, DelegatorCandidate[]>();
  const accounts = new Map<string, KoiosAccountInfo>();
  let phase1DelegatorRows = 0;

  const acctCursor = checkpointRow?.accountInfoStakeCursor ?? null;
  const stakeRows = await delegationClient.stakeAddress.findMany({
    where: acctCursor ? { stakeAddress: { gt: acctCursor } } : undefined,
    select: { stakeAddress: true },
    orderBy: { stakeAddress: "asc" },
    take: DREP_DELEGATION_ACCOUNT_INFO_MAX_STAKES_PER_RUN + 1,
  });
  const hasMoreStakes = stakeRows.length > DREP_DELEGATION_ACCOUNT_INFO_MAX_STAKES_PER_RUN;
  const stakeBatch = hasMoreStakes
    ? stakeRows.slice(0, DREP_DELEGATION_ACCOUNT_INFO_MAX_STAKES_PER_RUN)
    : stakeRows;
  const nextAcctCursor: string | null =
    stakeBatch.length === 0
      ? null
      : hasMoreStakes
        ? stakeBatch[stakeBatch.length - 1]!.stakeAddress
        : null;

  async function collectAccountEvidence(requested: Set<string>) {
    if (!requested.size) return;
    const previousSize = accounts.size;
    const infos = await getAccountInfoBatch([...requested], {
      source: "ingestion.delegation-sync.account-info",
    });
    for (const info of infos) {
      if (!requested.has(info?.stake_address) || accounts.has(info.stake_address)) {
        throw new Error("Unexpected or duplicate stake in Koios account_info");
      }
      accounts.set(info.stake_address, info);
    }
    if (accounts.size - previousSize !== requested.size) {
      throw new Error(`Incomplete Koios account_info: ${accounts.size - previousSize}/${requested.size}`);
    }
  }

  await collectAccountEvidence(new Set(stakeBatch.map(row => row.stakeAddress)));

  const msPerDay = 24 * 60 * 60 * 1000;
  const lastFullAt = checkpointRow?.lastFullAllDrepsScanAt
    ? new Date(checkpointRow.lastFullAllDrepsScanAt).getTime()
    : 0;
  const runFullAllDreps =
    lastFullAt === 0 ||
    Date.now() - lastFullAt > DREP_DELEGATION_FULL_ALL_DREPS_MIN_INTERVAL_DAYS * msPerDay ||
    shouldForceBackfill ||
    shouldBackfill;

  let phase1DrepsTarget = drepIds;
  if (!runFullAllDreps) {
    const shardIdx =
      ((checkpointRow?.drepShardIndex ?? 0) % DREP_DELEGATION_SHARD_COUNT +
        DREP_DELEGATION_SHARD_COUNT) %
      DREP_DELEGATION_SHARD_COUNT;
    phase1DrepsTarget = drepIds.filter(
      (_id, index) => index % DREP_DELEGATION_SHARD_COUNT === shardIdx
    );
  }

  const heavyLaneClient = prisma as Prisma.TransactionClient & { syncStatus: any };
  const heavyLaneStartedAt = new Date();
  await withIngestionDbWrite(prisma, "delegation-sync.heavy-lane.syncStatus.upsert", () =>
    heavyLaneClient.syncStatus.upsert({
      where: { jobName: KOIOS_HEAVY_DREP_DELEGATORS_LANE_JOB_NAME },
      create: {
        jobName: KOIOS_HEAVY_DREP_DELEGATORS_LANE_JOB_NAME,
        displayName: "Koios Heavy /drep_delegators Lane",
        isRunning: true,
        startedAt: heavyLaneStartedAt,
        completedAt: null,
        expiresAt: new Date(heavyLaneStartedAt.getTime() + HEAVY_LANE_LOCK_TTL_MS),
        errorMessage: null,
      },
      update: {
        isRunning: true,
        startedAt: heavyLaneStartedAt,
        completedAt: null,
        expiresAt: new Date(heavyLaneStartedAt.getTime() + HEAVY_LANE_LOCK_TTL_MS),
        errorMessage: null,
      },
    })
  );

  let delegatorFetchResult: {
    successful: Array<{ drepId: string; delegators: KoiosDrepDelegator[] }>;
    failed: Array<{ id: string; error: string }>;
  };
  try {
    delegatorFetchResult = await processInParallel(
      phase1DrepsTarget,
      (drepId) => drepId,
      async (drepId) => {
        const delegators = await fetchDelegatorsForDrep(drepId);
        if (!Array.isArray(delegators) || delegators.some(row =>
          typeof row?.stake_address !== "string" || !row.stake_address.trim() ||
          typeof row.amount !== "string" || !/^\d+$/.test(row.amount) ||
          (row.epoch_no != null && (!Number.isSafeInteger(row.epoch_no) || row.epoch_no < 0))
        )) throw new Error("Invalid Koios drep_delegators response");
        phase1DelegatorRows += delegators.length;
        return { drepId, delegators };
      },
      DREP_DELEGATION_SYNC_CONCURRENCY
    );
  } finally {
    await withIngestionDbWrite(prisma, "delegation-sync.heavy-lane.syncStatus.release", () =>
      heavyLaneClient.syncStatus.update({
        where: { jobName: KOIOS_HEAVY_DREP_DELEGATORS_LANE_JOB_NAME },
        data: {
          isRunning: false,
          completedAt: new Date(),
          expiresAt: null,
        },
      })
    );
  }

  // Don't apply a partial snapshot or advance either cursor. The caller may
  // retry this same shard. No staging rows are needed for an in-memory plan.
  const failed = delegatorFetchResult.failed.map(f => ({ drepId: f.id, error: f.error }));
  if (failed.length) {
    const failure = {
      isRunning: false, completedAt: new Date(), lastResult: "error", itemsProcessed: 0,
      errorMessage: JSON.stringify({
        type: "phase1-fetch-failures", failedCount: failed.length, failClosed: true,
        drepIds: failed.slice(0, 20).map(f => f.drepId),
      }),
    };
    await withIngestionDbWrite(prisma, "delegation-sync.fetch-failures", () =>
      prisma.syncStatus.upsert({
        where: { jobName: DELEGATION_FULL_SCAN_WINDOW_JOB_NAME },
        create: { jobName: DELEGATION_FULL_SCAN_WINDOW_JOB_NAME,
          displayName: "DRep Delegation Full Scan Window", ...failure },
        update: failure,
      })
    );
    console.warn(`[DRep Delegation Sync] Skipped writes after ${failed.length} fetch failures`);
    logIntegrityEvent({
      stream: "delegation", unit: "drep-delegation-sync", outcome: "failed",
      lagSeconds: Math.floor((Date.now() - startedAtMs) / 1000), partialFailures: failed.length,
    });
    return {
      currentEpoch, lastProcessedEpoch, maxDelegationEpoch: lastProcessedEpoch,
      drepsProcessed: delegatorFetchResult.successful.length,
      delegatorsProcessed: 0, statesUpdated: 0, changesInserted: 0, failed,
    };
  }

  for (const { drepId, delegators } of delegatorFetchResult.successful) {
    if (isCardanoAlwaysDelegationDrepId(drepId)) continue;
    for (const delegator of delegators) {
      const address = delegator.stake_address;
      const candidates = delegatorCandidatesByStake.get(address);
      if (candidates) candidates.push({ drepId, delegator });
      else delegatorCandidatesByStake.set(address, [{ drepId, delegator }]);
    }
  }

  const registrations = registrationHistory(await prisma.drepLifecycleEvent.findMany({
    where: {
      drepId: { in: phase1DrepsTarget },
      action: { in: ["registration", "deregistration"] },
    },
    select: { drepId: true, action: true, epochNo: true },
  }));
  const allDelegatorsByStake = new Map<string, DelegatorCandidate>();
  const allStakeAddresses = new Set<string>();
  const conflicts: string[] = [];
  let disagreements = 0;
  for (const [address, candidates] of delegatorCandidatesByStake) {
    const account = accounts.get(address);
    // account_info cannot supply a delegation epoch. Never invent a candidate
    // from its balance, or allow contradictory observations to change a stake.
    if (account && (accountEvidence(account) !== "delegated" ||
        !candidates.some(c => c.drepId === account.delegated_drep))) {
      disagreements++;
      continue;
    }
    if (candidates.some(c => c.drepId !== candidates[0]!.drepId)) {
      conflicts.push(address);
      continue;
    }
    const latest = candidates.reduce((a, b) =>
      (a.delegator.epoch_no ?? -1) >= (b.delegator.epoch_no ?? -1) ? a : b
    );
    if (candidates.some(c => c.delegator.epoch_no === latest.delegator.epoch_no &&
        c.delegator.amount !== latest.delegator.amount)) {
      disagreements++;
      continue;
    }
    allDelegatorsByStake.set(address, latest);
  }

  const conflictHistory = await fetchAccountUpdateHistoryForStakes(conflicts);
  for (const address of conflicts) {
    const winner = resolveConflictWithHistory(
      delegatorCandidatesByStake.get(address)!, conflictHistory.get(address)
    );
    if (winner && (!accounts.has(address) || accounts.get(address)?.delegated_drep === winner.drepId)) {
      allDelegatorsByStake.set(address, winner);
    } else {
      disagreements++;
    }
  }
  let excludedByLifecycle = 0;
  for (const [address, candidate] of allDelegatorsByStake) {
    if (conflictsWithRegistration(registrations.get(candidate.drepId), candidate.delegator.epoch_no)) {
      allDelegatorsByStake.delete(address);
      excludedByLifecycle++;
      continue;
    }
    allStakeAddresses.add(address);
  }
  if (excludedByLifecycle) {
    console.log(`[DRep Delegation Sync] Ignored ${excludedByLifecycle} listings outside the current registration`);
  }
  // Include the sweep in the existing-state lookup, but never treat its size
  // as DRep coverage. Even a conflicted list entry vetoes an undelegation.
  for (const address of accounts.keys()) allStakeAddresses.add(address);
  const allStakeAddressArray = Array.from(allStakeAddresses);
  const existingStateMap = new Map<
    string,
    {
      stakeAddress: string;
      drepId: string | null;
      amount: bigint | null;
      delegatedEpoch: number | null;
    }
  >();
  // Coverage measures raw list membership even when we decline to apply a
  // listing. Do not enqueue excluded listings for initial history backfill.
  const lookupAddresses = runFullAllDreps
    ? Array.from(new Set([...delegatorCandidatesByStake.keys(), ...accounts.keys()]))
    : allStakeAddressArray;
  const existingStateChunks = chunkArray(lookupAddresses, 5000);
  for (const chunk of existingStateChunks) {
    const existingStates: Array<{
      stakeAddress: string;
      drepId: string | null;
      amount: bigint | null;
      delegatedEpoch: number | null;
    }> = await delegationClient.stakeDelegationState.findMany({
      where: { stakeAddress: { in: chunk } },
      select: {
        stakeAddress: true,
        drepId: true,
        amount: true,
        delegatedEpoch: true,
      },
    });
    for (const row of existingStates) {
      existingStateMap.set(row.stakeAddress, row);
    }
  }

  // A sharded scan cannot see every possible competing DRep. Cross-check
  // moves and reactivations only, reusing account data already fetched above.
  const verify = new Set<string>();
  for (const [address, candidate] of allDelegatorsByStake) {
    const old = existingStateMap.get(address);
    if (old && old.drepId !== candidate.drepId && !accounts.has(address)) {
      verify.add(address);
    }
  }
  await collectAccountEvidence(verify);
  for (const address of verify) {
    const account = accounts.get(address)!;
    if (accountEvidence(account) !== "delegated" ||
        account.delegated_drep !== allDelegatorsByStake.get(address)!.drepId) {
      allDelegatorsByStake.delete(address);
      disagreements++;
    }
  }
  if (disagreements) {
    console.warn(`[Integrity] delegation_observations_deferred count=${disagreements}`);
  }

  console.log(
    `[DRep Delegation Sync] Phase 1 complete: ${allStakeAddresses.size} unique stake addresses (shard/full DReps fetched=${delegatorFetchResult.successful.length} fullAllDreps=${runFullAllDreps})`
  );

  // ============================================================
  // PHASE 2: Identify NEW stake addresses and backfill history
  // ============================================================
  console.log(`[DRep Delegation Sync] Phase 2: Identifying new stake addresses...`);

  const backfilledStakeAddresses = new Set<string>();
  const latestHistoryByStake = new Map<
    string,
    { drepId: string; epochNo: number | null }
  >();

  const existingStakeAddressSet = new Set<string>();
  const existingStakeAddressChunks = chunkArray(allStakeAddressArray, 5000);
  for (const chunk of existingStakeAddressChunks) {
    const existingStakeAddressRows: Array<{ stakeAddress: string }> =
      await delegationClient.stakeAddress.findMany({
        where: { stakeAddress: { in: chunk } },
        select: { stakeAddress: true },
      });
    for (const row of existingStakeAddressRows) {
      existingStakeAddressSet.add(row.stakeAddress);
    }
  }
  const newStakeAddresses = allStakeAddressArray.filter(
    (addr) => !existingStakeAddressSet.has(addr)
  );

  console.log(
    `[DRep Delegation Sync] Found ${newStakeAddresses.length} new stake addresses (existing: ${existingStakeAddressSet.size})`
  );

  if (newStakeAddresses.length > 0) {
    await withIngestionDbWrite(
      prisma,
      "delegation-sync.stakeAddress.createMany",
      () =>
        delegationClient.stakeAddress.createMany({
          data: newStakeAddresses.map((stakeAddress) => ({ stakeAddress })),
          skipDuplicates: true,
        })
    );
  }

  // Handle initial backfill vs incremental sync
  if (shouldForceBackfill) {
    console.log(
      `[DRep Delegation Sync] FORCE backfill enabled: fetching history for all ${allStakeAddressArray.length} stake addresses...`
    );
    const backfill = await backfillStakeDelegationHistory(
      delegationClient,
      allStakeAddressArray,
      {
        jobName: FORCE_DREP_DELEGATION_BACKFILL_JOB_NAME,
        displayName: "DRep Delegation Backfill (Force)",
      }
    );
    for (const [stakeAddress, latest] of backfill.latestByStake.entries()) {
      latestHistoryByStake.set(stakeAddress, latest);
      backfilledStakeAddresses.add(stakeAddress);
    }
    console.log(
      `[DRep Delegation Sync] FORCE backfill complete: changesInserted=${backfill.changesInserted}`
    );
  } else if (shouldBackfill && !hasBackfillCheckpoint) {
    console.log(
      `[DRep Delegation Sync] Initial backfill: fetching history for all ${allStakeAddressArray.length} stake addresses...`
    );
    const backfill = await backfillStakeDelegationHistory(
      delegationClient,
      allStakeAddressArray,
      {
        jobName: DREP_DELEGATION_BACKFILL_JOB_NAME,
        displayName: "DRep Delegation Backfill",
      }
    );
    for (const [stakeAddress, latest] of backfill.latestByStake.entries()) {
      latestHistoryByStake.set(stakeAddress, latest);
      backfilledStakeAddresses.add(stakeAddress);
    }
    console.log(
      `[DRep Delegation Sync] Initial backfill complete: changesInserted=${backfill.changesInserted}`
    );
  } else if (shouldBackfill && hasBackfillCheckpoint) {
    console.log(
      `[DRep Delegation Sync] Resuming backfill from cursor=${backfillStatus?.backfillCursor ?? "null"}`
    );
    const allExistingAddresses = Array.from(existingStakeAddressSet);
    const backfill = await backfillStakeDelegationHistory(
      delegationClient,
      allExistingAddresses,
      {
        jobName: DREP_DELEGATION_BACKFILL_JOB_NAME,
        displayName: "DRep Delegation Backfill",
      }
    );
    for (const [stakeAddress, latest] of backfill.latestByStake.entries()) {
      latestHistoryByStake.set(stakeAddress, latest);
      backfilledStakeAddresses.add(stakeAddress);
    }
    console.log(
      `[DRep Delegation Sync] Backfill resumed: changesInserted=${backfill.changesInserted}`
    );
  } else if (newStakeAddresses.length > 0) {
    console.log(
      `[DRep Delegation Sync] Incremental sync: backfilling history for ${newStakeAddresses.length} new stake addresses only...`
    );
    const backfill = await backfillStakeDelegationHistory(
      delegationClient,
      newStakeAddresses
    );
    for (const [stakeAddress, latest] of backfill.latestByStake.entries()) {
      latestHistoryByStake.set(stakeAddress, latest);
      backfilledStakeAddresses.add(stakeAddress);
    }
    console.log(
      `[DRep Delegation Sync] Incremental backfill complete: changesInserted=${backfill.changesInserted}`
    );
  } else {
    console.log(
      `[DRep Delegation Sync] No new stake addresses - skipping history backfill`
    );
  }

  // ============================================================
  // PHASE 3: Process delegator data - update states, detect changes
  // ============================================================
  console.log(`[DRep Delegation Sync] Phase 3: Processing delegator state updates...`);

  const toCreate: Array<{
    stakeAddress: string;
    drepId: string;
    amount: bigint;
    delegatedEpoch: number | null;
  }> = [];
  const toUpdate: Array<{
    stakeAddress: string;
    drepId: string;
    amount: bigint;
    delegatedEpoch: number | null;
  }> = [];
  const toClear: Array<{ stakeAddress: string; drepId: string }> = [];
  const changesByStake = new Map<string, Prisma.StakeDelegationChangeCreateManyInput>();

  let maxDelegationEpoch = lastProcessedEpoch;

  for (const [stakeAddress, { drepId, delegator }] of allDelegatorsByStake) {
    const epochNo =
      typeof delegator.epoch_no === "number" ? delegator.epoch_no : null;
    if (epochNo !== null) maxDelegationEpoch = Math.max(maxDelegationEpoch, epochNo);

    const amount = BigInt(delegator.amount);
    const currentState = existingStateMap.get(stakeAddress);
    const stateChanged = !currentState || currentState.drepId !== drepId;
    const delegatedEpoch = epochNo ?? (stateChanged ? null : currentState?.delegatedEpoch ?? null);
    const stateNeedsUpdate =
      !currentState ||
      currentState.drepId !== drepId ||
      currentState.amount !== amount ||
      currentState.delegatedEpoch !== delegatedEpoch;

    const historyLatest = latestHistoryByStake.get(stakeAddress);
    const historyMatchesCurrent =
      historyLatest?.drepId === drepId &&
      backfilledStakeAddresses.has(stakeAddress);

    if (stateChanged && !historyMatchesCurrent) {
      changesByStake.set(stakeAddress, {
        stakeAddress,
        fromDrepId: currentState?.drepId ?? "",  // Sentinel for no previous DRep
        toDrepId: drepId,
        delegatedEpoch: delegatedEpoch ?? -1,    // Sentinel for unknown epoch
      });
    }

    if (stateNeedsUpdate) {
      if (!currentState) {
        toCreate.push({ stakeAddress, drepId, amount, delegatedEpoch });
      } else {
        toUpdate.push({ stakeAddress, drepId, amount, delegatedEpoch });
      }
    }
  }

  let clearsBlocked = false;
  if (runFullAllDreps) {
    const active = await delegationClient.stakeDelegationState.count({
      where: { drepId: { not: null } },
    });
    const scanned = new Set(drepIds);
    let covered = 0;
    for (const [stakeAddress, state] of existingStateMap) {
      if (!state.drepId) continue;
      if (delegatorCandidatesByStake.has(stakeAddress)) {
        covered++;
        continue;
      }
      const account = accounts.get(stakeAddress);
      if (!account || !scanned.has(state.drepId)) continue;
      if (corroboratesExit(account, state.delegatedEpoch, registrations.get(state.drepId))) {
        toClear.push({ stakeAddress, drepId: state.drepId });
      }
    }

    // Never promote a suspicious snapshot by repeating it. Matching counts
    // say nothing about which accounts disappeared or why.
    const report = assessDelegationCoverage(active, covered, toClear.length);
    clearsBlocked = report.reasons.length > 0;
    const guardStatus = {
      isRunning: false, completedAt: new Date(),
      lastResult: clearsBlocked ? "error" : "success",
      itemsProcessed: toClear.length,
      errorMessage: clearsBlocked ? JSON.stringify(report) : null,
    };
    await withIngestionDbWrite(prisma, "delegation-sync.clear-guard", () =>
      prisma.syncStatus.upsert({
        where: { jobName: DELEGATION_CLEAR_GUARD_JOB_NAME },
        create: { jobName: DELEGATION_CLEAR_GUARD_JOB_NAME,
          displayName: "DRep Delegation Clear Guard", ...guardStatus },
        update: guardStatus,
      })
    );
    if (clearsBlocked) {
      console.warn(`[Integrity] delegation_clear_guard_blocked ${JSON.stringify(report)}`);
      toClear.length = 0;
    }
  }

  for (const { stakeAddress, drepId } of toClear) {
    changesByStake.set(stakeAddress, {
      stakeAddress, fromDrepId: drepId, toDrepId: "", delegatedEpoch: -1,
    });
  }

  const drepIdsForStakeStateFk = new Set<string>();
  for (const r of toCreate) drepIdsForStakeStateFk.add(r.drepId);
  for (const r of toUpdate) drepIdsForStakeStateFk.add(r.drepId);
  for (const c of changesByStake.values()) {
    if (c.fromDrepId?.trim()) drepIdsForStakeStateFk.add(c.fromDrepId);
    if (c.toDrepId?.trim()) drepIdsForStakeStateFk.add(c.toDrepId);
  }
  if (drepIdsForStakeStateFk.size > 0) {
    const ensureResult = await ensureDrepsExist(prisma, [...drepIdsForStakeStateFk]);
    if (ensureResult.created > 0) {
      console.log(
        `[DRep Delegation Sync] Ensured ${ensureResult.created} DRep row(s) in inventory for delegation state / change-log FKs`
      );
    }
  }

  // Each batch commits its state and corresponding history together. Recompute
  // differences on retry: offsets into a newly fetched snapshot are unsafe.
  let phase3ChangeRowsInserted = 0;
  const client = prisma as Prisma.TransactionClient & {
    $transaction?: (fn: (tx: Prisma.TransactionClient) => Promise<number>) => Promise<number>;
  };
  async function applyBatch(
    rows: Array<{ stakeAddress: string }>,
    write: (tx: Prisma.TransactionClient) => Promise<number>
  ) {
    const changes = rows.flatMap(row => changesByStake.get(row.stakeAddress) ?? []);
    const commit = async (tx: Prisma.TransactionClient) => {
      if (await write(tx) !== rows.length) {
        throw new Error("Delegation state changed during sync; retry with fresh data");
      }
      if (!changes.length) return 0;
      return batchPayloadCount(await tx.stakeDelegationChange.createMany({
        data: changes, skipDuplicates: true,
      }));
    };
    phase3ChangeRowsInserted += await withIngestionDbWrite(prisma, "delegation-sync.apply-batch",
      () => client.$transaction ? client.$transaction(commit) : commit(prisma)
    );
  }

  for (const batch of chunkArray(toCreate, 1000)) {
    await applyBatch(batch, async tx => batchPayloadCount(
      await tx.stakeDelegationState.createMany({ data: batch, skipDuplicates: true })
    ));
  }
  const updateSize = getBoundedIntEnv("DELEGATION_PHASE3_UPDATE_CHUNK_SIZE", 100, 20, 1000);
  for (const batch of chunkArray(toUpdate, updateSize)) {
    await applyBatch(batch, tx => updateStakeDelegationStateBatch(tx,
      batch.map(row => ({ ...row, previousDrep: existingStateMap.get(row.stakeAddress)!.drepId }))
    ));
  }
  const clearSize = getBoundedIntEnv("DELEGATION_PHASE3_CLEAR_CHUNK_SIZE", 500, 50, 5000);
  for (const batch of chunkArray(toClear, clearSize)) {
    await applyBatch(batch, async tx => batchPayloadCount(
      await tx.stakeDelegationState.updateMany({
        where: { OR: batch },
        data: { drepId: null, amount: null, delegatedEpoch: null },
      })
    ));
  }

  const touchedDrepIds = new Set<string>();
  for (const row of toCreate) touchedDrepIds.add(row.drepId);
  for (const row of toUpdate) touchedDrepIds.add(row.drepId);
  for (const c of changesByStake.values()) {
    if (c.fromDrepId) touchedDrepIds.add(c.fromDrepId);
    if (c.toDrepId) touchedDrepIds.add(c.toDrepId);
  }

  const refreshResult =
    touchedDrepIds.size > 0
      ? await refreshDrepDelegatorCountsForDrepIds(
          delegationClient as Prisma.TransactionClient,
          [...touchedDrepIds]
        )
      : { updated: 0 };
  if (refreshResult.updated > 0) {
    console.log(
      `[DRep Delegation Sync] Refreshed delegator_count for ${refreshResult.updated} DRep row(s) (partial)`
    );
  }

  console.log(
    `[DRep Delegation Sync] Phase 3 complete: created=${toCreate.length}, updated=${toUpdate.length}, cleared=${toClear.length}, changesInserted=${phase3ChangeRowsInserted} changesCandidates=${changesByStake.size}`
  );

  // Advance the sweep only after all state, history and count writes succeeded.
  const completedAt = new Date();
  await withIngestionDbWrite(prisma, "delegation-sync.phase3.complete", () =>
    prisma.syncStatus.upsert({
      where: { jobName: DREP_DELEGATION_PHASE3_JOB_NAME },
      create: { jobName: DREP_DELEGATION_PHASE3_JOB_NAME,
        displayName: "DRep Delegation Phase 3", backfillCompletedAt: completedAt },
      update: { backfillCursor: null, backfillCompletedAt: completedAt },
    })
  );
  await withIngestionDbWrite(prisma, "delegation-sync.checkpoint.complete", () =>
    prisma.delegationSyncCheckpoint.update({
      where: { id: "default" },
      data: {
        phase3CheckpointJson: null,
        accountInfoStakeCursor: nextAcctCursor,
        ...(runFullAllDreps ? { lastFullAllDrepsScanAt: completedAt } : {
          drepShardIndex: ((checkpointRow?.drepShardIndex ?? 0) + 1) % DREP_DELEGATION_SHARD_COUNT,
        }),
      },
    })
  );

  // Update sync state
  if (maxDelegationEpoch > lastProcessedEpoch) {
    await withIngestionDbWrite(
      prisma,
      "delegation-sync.stakeDelegationSyncState.update-lastProcessedEpoch",
      () =>
        delegationClient.stakeDelegationSyncState.update({
          where: { id: STAKE_DELEGATION_SYNC_STATE_ID },
          data: { lastProcessedEpoch: maxDelegationEpoch },
        })
    );
  }

  const status = {
    isRunning: false, completedAt,
    lastResult: clearsBlocked || disagreements ? "partial" : "success",
    itemsProcessed: allDelegatorsByStake.size,
    errorMessage: clearsBlocked || disagreements
      ? JSON.stringify({ clearsBlocked, deferredConflicts: disagreements }) : null,
  };
  await withIngestionDbWrite(prisma, "delegation-sync.full-scan-window.complete", () =>
    prisma.syncStatus.upsert({
      where: { jobName: DELEGATION_FULL_SCAN_WINDOW_JOB_NAME },
      create: { jobName: DELEGATION_FULL_SCAN_WINDOW_JOB_NAME,
        displayName: "DRep Delegation Full Scan Window", ...status },
      update: status,
    })
  );

  console.log(
    `[DRep Delegation Sync] metrics phase1Dreps=${phase1DrepsTarget.length} phase1Rows=${phase1DelegatorRows} uniqueStakes=${allStakeAddresses.size} duplicateStakeConflicts=${conflicts.length} deferred=${disagreements} newStakes=${newStakeAddresses.length} creates=${toCreate.length} updates=${toUpdate.length} cleared=${toClear.length} changesCandidate=${changesByStake.size} changesInserted=${phase3ChangeRowsInserted} fetchFailures=${failed.length}`
  );

  const result = {
    currentEpoch,
    lastProcessedEpoch,
    maxDelegationEpoch,
    drepsProcessed: delegatorFetchResult.successful.length,
    delegatorsProcessed: allDelegatorsByStake.size,
    statesUpdated: toCreate.length + toUpdate.length + toClear.length,
    changesInserted: phase3ChangeRowsInserted,
    ...(clearsBlocked && { clearsBlocked: true }),
    ...(disagreements && { deferredConflicts: disagreements }),
    failed,
  };
  logIntegrityEvent({
    stream: "delegation",
    unit: "drep-delegation-sync",
    outcome: clearsBlocked || disagreements ? "partial" : "success",
    lagSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
    partialFailures: failed.length,
  });
  return result;
  } finally {
    await releaseDelegationWriterLock(prisma).catch((err: unknown) =>
      console.warn(
        `[DRep Delegation Sync] delegation writer unlock failed: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }
}
