const mockGetAccountInfoBatch = jest.fn();
const mockGetAccountUpdateHistoryBatch = jest.fn();
const mockGetTxInfoBatch = jest.fn();
const mockListAllDrepDelegators = jest.fn();
const mockSyncAllDrepsInventory = jest.fn();
const mockEnsureDrepsExist = jest.fn();
const mockRefreshDrepDelegatorCounts = jest.fn();
const mockGetKoiosCurrentEpoch = jest.fn();

jest.mock("../src/services/ingestion/delegation-writer-lock", () => ({
  tryAcquireDelegationWriterLock: jest.fn().mockResolvedValue(true),
  releaseDelegationWriterLock: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../src/services/governanceProvider", () => ({
  getAccountInfoBatch: (...args: unknown[]) => mockGetAccountInfoBatch(...args),
  getAccountUpdateHistoryBatch: (...args: unknown[]) =>
    mockGetAccountUpdateHistoryBatch(...args),
  getTxInfoBatch: (...args: unknown[]) => mockGetTxInfoBatch(...args),
  listAllDrepDelegators: (...args: unknown[]) => mockListAllDrepDelegators(...args),
}));

jest.mock("../src/services/ingestion/drep-sync.service", () => {
  const actual = jest.requireActual(
    "../src/services/ingestion/drep-sync.service"
  ) as typeof import("../src/services/ingestion/drep-sync.service");
  return {
    ...actual,
    syncAllDrepsInventory: (...args: unknown[]) => mockSyncAllDrepsInventory(...args),
    ensureDrepsExist: (...args: unknown[]) => mockEnsureDrepsExist(...args),
    refreshDrepDelegatorCountsForDrepIds: (...args: unknown[]) =>
      mockRefreshDrepDelegatorCounts(...args),
  };
});

jest.mock("../src/services/ingestion/sync-utils", () => ({
  DREP_DELEGATOR_MIN_VOTING_POWER: BigInt(0),
  DREP_DELEGATION_SYNC_CONCURRENCY: 4,
  DREP_DELEGATION_SHARD_COUNT: 8,
  DREP_DELEGATION_ACCOUNT_INFO_MAX_STAKES_PER_RUN: 2500,
  DREP_DELEGATION_FULL_ALL_DREPS_MIN_INTERVAL_DAYS: 7,
  DREP_DELEGATION_DB_UPDATE_CONCURRENCY: 2,
  STAKE_DELEGATION_SYNC_STATE_ID: "stake-delegation-sync",
  DREP_DELEGATION_BACKFILL_JOB_NAME: "drep-delegation-backfill",
  FORCE_DREP_DELEGATION_BACKFILL_JOB_NAME: "drep-delegation-backfill-force",
  DREP_DELEGATION_PHASE3_JOB_NAME: "drep-delegation-phase3",
  KOIOS_ACCOUNT_UPDATE_HISTORY_BATCH_SIZE: 1000,
  chunkArray: <T>(items: T[], size: number) => {
    const chunks: T[][] = [];
    for (let index = 0; index < items.length; index += size) {
      chunks.push(items.slice(index, index + size));
    }
    return chunks;
  },
  getKoiosCurrentEpoch: (...args: unknown[]) => mockGetKoiosCurrentEpoch(...args),
}));

import { syncDrepDelegationChanges } from "../src/services/ingestion/delegation-sync.service";

type PrismaMockOptions = {
  backfillStatus?: any;
  phase3Status?: any;
  clearGuardStatus?: any;
  sweep?: string[];
  lastFull?: Date;
  existingStakeAddresses?: string[];
  existingStates?: Array<{
    stakeAddress: string;
    drepId: string | null;
    amount: bigint | null;
    delegatedEpoch: number | null;
  }>;
  existingChangeRows?: Array<{
    stakeAddress: string;
    fromDrepId: string;
    toDrepId: string;
    delegatedEpoch: number;
  }>;
  drepRows?: Array<{ drepId: string }>;
  syncState?: { lastProcessedEpoch: number | null };
  recentDrepSync?: any;
};

function createPrismaMock(options: PrismaMockOptions = {}) {
  const existingStakeAddresses = new Set(options.existingStakeAddresses ?? []);
  const existingStates = options.existingStates ?? [];
  const existingChangeRows = options.existingChangeRows ?? [];
  const drepRows = options.drepRows ?? [{ drepId: "drep_target" }];
  const syncState = options.syncState ?? { lastProcessedEpoch: 600 };

  const prisma = {
    $executeRaw: jest.fn().mockImplementation(async (_sql, rows) => rows.values.length / 5),
    $queryRaw: jest.fn().mockResolvedValue([{ acquired: true }]),
    $transaction: jest.fn().mockImplementation(async (fn) => fn(prisma)),
    drep: {
      findMany: jest.fn().mockResolvedValue(drepRows),
    },
    drepLifecycleEvent: { findMany: jest.fn().mockResolvedValue([]) },
    epochAnalyticsSync: {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          options.recentDrepSync ?? { epoch: 600, drepsSyncedAt: new Date() }
        ),
    },
    stakeAddress: {
      findMany: jest.fn().mockImplementation(async (args: any) => {
        if (args?.take) return (options.sweep ?? []).map(stakeAddress => ({ stakeAddress }));
        const where = args?.where;
        if (where?.stakeAddress?.gt !== undefined) {
          return [];
        }
        const requested = where?.stakeAddress?.in ?? [];
        return requested
          .filter((stakeAddress: string) => existingStakeAddresses.has(stakeAddress))
          .map((stakeAddress: string) => ({ stakeAddress }));
      }),
      createMany: jest.fn().mockImplementation(async ({ data }: any) => ({
        count: data.length,
      })),
    },
    stakeDelegationState: {
      findFirst: jest.fn().mockResolvedValue(existingStates[0] ?? null),
      count: jest.fn().mockImplementation(async ({ where }: any) => {
        if (where?.drepId?.not === null) {
          return existingStates.filter((row) => row.drepId !== null).length;
        }
        return 0;
      }),
      findMany: jest.fn().mockImplementation(async (args: any) => {
        const where = args?.where;
        if (where?.drepId?.not === null) {
          let rows = existingStates
            .filter((row) => row.drepId !== null)
            .map((row) => ({ stakeAddress: row.stakeAddress }))
            .sort((a, b) => a.stakeAddress.localeCompare(b.stakeAddress));
          if (args?.cursor?.stakeAddress) {
            const idx = rows.findIndex((r) => r.stakeAddress === args.cursor.stakeAddress);
            if (idx >= 0) {
              const skip = args.skip ?? 0;
              rows = rows.slice(idx + skip);
            }
          }
          const take = args.take;
          if (typeof take === "number") {
            rows = rows.slice(0, take);
          }
          return rows;
        }
        const requested = new Set(where?.stakeAddress?.in ?? []);
        return existingStates.filter((row) => requested.has(row.stakeAddress));
      }),
      createMany: jest.fn().mockImplementation(async ({ data }: any) => ({
        count: data.length,
      })),
      update: jest.fn().mockImplementation(async ({ where, data }: any) => {
        const row = existingStates.find((state) => state.stakeAddress === where?.stakeAddress);
        if (row) {
          row.drepId = data?.drepId ?? row.drepId;
          row.amount = data?.amount ?? row.amount;
          row.delegatedEpoch = data?.delegatedEpoch ?? row.delegatedEpoch;
        }
        return {};
      }),
      updateMany: jest.fn().mockImplementation(async ({ where, data }: any) => {
        const requested = new Set(where.OR.map((r: any) => r.stakeAddress));
        let count = 0;
        for (const row of existingStates) {
          if (requested.has(row.stakeAddress) && row.drepId !== null) {
            row.drepId = data?.drepId ?? null;
            row.amount = data?.amount ?? null;
            row.delegatedEpoch = data?.delegatedEpoch ?? null;
            count += 1;
          }
        }
        return { count };
      }),
    },
    stakeDelegationChange: {
      findMany: jest.fn().mockImplementation(async ({ where }: any) => {
        const orFilters = where?.OR;
        if (Array.isArray(orFilters) && orFilters.length > 0) {
          return existingChangeRows.filter((row) =>
            orFilters.some(
              (entry: any) =>
                entry?.stakeAddress === row.stakeAddress &&
                entry?.fromDrepId === row.fromDrepId &&
                entry?.toDrepId === row.toDrepId &&
                entry?.delegatedEpoch === row.delegatedEpoch
            )
          );
        }
        const requested = new Set(where?.stakeAddress?.in ?? []);
        return existingChangeRows.filter((row) => requested.has(row.stakeAddress));
      }),
      createMany: jest.fn().mockImplementation(async ({ data, skipDuplicates }: any) => {
        if (!skipDuplicates) {
          return { count: data.length };
        }
        let inserted = 0;
        for (const row of data) {
          const exists = existingChangeRows.some(
            (e) =>
              e.stakeAddress === row.stakeAddress &&
              e.fromDrepId === row.fromDrepId &&
              e.toDrepId === row.toDrepId &&
              e.delegatedEpoch === row.delegatedEpoch
          );
          if (!exists) {
            inserted += 1;
            existingChangeRows.push({
              stakeAddress: row.stakeAddress,
              fromDrepId: row.fromDrepId,
              toDrepId: row.toDrepId,
              delegatedEpoch: row.delegatedEpoch,
            });
          }
        }
        return { count: inserted };
      }),
    },
    stakeDelegationSyncState: {
      upsert: jest.fn().mockResolvedValue(syncState),
      update: jest.fn().mockResolvedValue({}),
    },
    delegationSyncCheckpoint: {
      upsert: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue({
        id: "default",
        accountInfoStakeCursor: null,
        drepShardIndex: 0,
        phase3CheckpointJson: null,
        lastFullAllDrepsScanAt: options.lastFull ?? null,
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    stakeDelegationStaging: {
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    syncStatus: {
      findUnique: jest.fn().mockImplementation(async ({ where }: any) => {
        switch (where?.jobName) {
          case "drep-delegation-backfill":
            return options.backfillStatus ?? null;
          case "drep-delegation-phase3":
            return options.phase3Status ?? null;
          case "drep-delegation-clear-guard":
            return options.clearGuardStatus ?? null;
          case "drep-delegation-backfill-force":
            return null;
          default:
            return null;
        }
      }),
      upsert: jest.fn().mockImplementation(async ({ where }: any) => {
        if (where?.jobName === "drep-delegation-backfill") {
          return {
            backfillCursor: options.backfillStatus?.backfillCursor ?? null,
            backfillItemsProcessed:
              options.backfillStatus?.backfillItemsProcessed ?? 0,
          };
        }

        return {};
      }),
      update: jest.fn().mockResolvedValue({}),
    },
  } as any;

  return prisma;
}

describe("delegation-sync.service", () => {
  const originalForce = process.env.FORCE_DREP_DELEGATION_BACKFILL;
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env.FORCE_DREP_DELEGATION_BACKFILL = "false";
    mockGetAccountInfoBatch.mockReset();
    mockGetAccountUpdateHistoryBatch.mockReset();
    mockGetTxInfoBatch.mockReset();
    mockListAllDrepDelegators.mockReset();
    mockSyncAllDrepsInventory.mockReset();
    mockEnsureDrepsExist.mockReset();
    mockRefreshDrepDelegatorCounts.mockReset();
    mockGetKoiosCurrentEpoch.mockReset();
    mockGetKoiosCurrentEpoch.mockResolvedValue(602);
    mockGetAccountInfoBatch.mockResolvedValue([]);
    mockGetAccountUpdateHistoryBatch.mockResolvedValue([]);
    mockGetTxInfoBatch.mockResolvedValue([]);
    mockRefreshDrepDelegatorCounts.mockResolvedValue({ updated: 0 });
    mockEnsureDrepsExist.mockResolvedValue({ created: 0 });
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    if (originalForce == null) delete process.env.FORCE_DREP_DELEGATION_BACKFILL;
    else process.env.FORCE_DREP_DELEGATION_BACKFILL = originalForce;
    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("backfills missing drep ids through tx info and creates current state rows for new stake addresses", async () => {
    const prisma = createPrismaMock({
      existingStakeAddresses: [],
      existingStates: [],
      backfillStatus: null,
      drepRows: [{ drepId: "drep_target" }],
    });

    mockListAllDrepDelegators.mockResolvedValue([
      {
        stake_address: "stake_test1",
        amount: "100",
        epoch_no: 602,
      },
    ]);
    mockGetAccountUpdateHistoryBatch.mockResolvedValue([
      {
        stake_address: "stake_test1",
        action_type: "delegation_drep",
        tx_hash: "tx-history-1",
        epoch_no: 600,
        absolute_slot: 123,
      },
    ]);
    mockGetTxInfoBatch.mockResolvedValue([
      {
        tx_hash: "tx-history-1",
        certificates: [
          {
            type: "vote_delegation",
            info: {
              stake_address: "stake_test1",
              drep_id: "drep_target",
            },
          },
        ],
      },
    ]);

    const result = await syncDrepDelegationChanges(prisma);

    expect(mockGetTxInfoBatch).toHaveBeenCalledWith(
      ["tx-history-1"],
      expect.objectContaining({
        includeCerts: true,
        source: "ingestion.delegation-sync.tx-info",
      })
    );
    expect(prisma.stakeDelegationChange.createMany).toHaveBeenCalledWith({
      data: [
        {
          stakeAddress: "stake_test1",
          fromDrepId: "",
          toDrepId: "drep_target",
          delegatedEpoch: 600,
        },
      ],
      skipDuplicates: true,
    });
    expect(prisma.stakeDelegationState.createMany).toHaveBeenCalledWith({
      data: [
        {
          stakeAddress: "stake_test1",
          drepId: "drep_target",
          amount: BigInt(100),
          delegatedEpoch: 602,
        },
      ],
      skipDuplicates: true,
    });
    expect(result).toEqual({
      currentEpoch: 602,
      lastProcessedEpoch: 600,
      maxDelegationEpoch: 602,
      drepsProcessed: 1,
      delegatorsProcessed: 1,
      statesUpdated: 1,
      changesInserted: 0,
      failed: [],
    });
    expect(mockSyncAllDrepsInventory).not.toHaveBeenCalled();
  });

  it("counts phase 3 changesInserted from rows inserted (skipDuplicates)", async () => {
    const prisma = createPrismaMock({
      backfillStatus: { backfillCompletedAt: new Date() },
      existingStakeAddresses: ["stake_test1"],
      existingStates: [
        {
          stakeAddress: "stake_test1",
          drepId: "drep_old",
          amount: BigInt(50),
          delegatedEpoch: 600,
        },
      ],
      existingChangeRows: [],
      drepRows: [{ drepId: "drep_new" }],
    });
    mockGetAccountInfoBatch.mockResolvedValue([
      { stake_address: "stake_test1", status: "registered", delegated_drep: "drep_new" },
    ]);
    mockListAllDrepDelegators.mockResolvedValue([
      { stake_address: "stake_test1", amount: "100", epoch_no: 601 },
    ]);
    const result = await syncDrepDelegationChanges(prisma);
    expect(result.changesInserted).toBe(1);
  });

  it("updates existing states without inserting duplicate phase-3 change rows", async () => {
    const prisma = createPrismaMock({
      backfillStatus: {
        backfillCompletedAt: new Date(),
      },
      existingStakeAddresses: ["stake_test1"],
      existingStates: [
        {
          stakeAddress: "stake_test1",
          drepId: "drep_old",
          amount: BigInt(50),
          delegatedEpoch: 600,
        },
      ],
      existingChangeRows: [
        {
          stakeAddress: "stake_test1",
          fromDrepId: "drep_old",
          toDrepId: "drep_new",
          delegatedEpoch: 601,
        },
      ],
      drepRows: [{ drepId: "drep_new" }],
    });
    mockGetAccountInfoBatch.mockResolvedValue([
      { stake_address: "stake_test1", status: "registered", delegated_drep: "drep_new" },
    ]);

    mockListAllDrepDelegators.mockResolvedValue([
      {
        stake_address: "stake_test1",
        amount: "100",
        epoch_no: 601,
      },
    ]);

    const result = await syncDrepDelegationChanges(prisma);

    expect(mockGetAccountUpdateHistoryBatch).not.toHaveBeenCalled();
    expect(mockGetTxInfoBatch).toHaveBeenCalledTimes(0);
    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(prisma.stakeDelegationChange.createMany).toHaveBeenCalledWith({
      data: [
        {
          stakeAddress: "stake_test1",
          fromDrepId: "drep_old",
          toDrepId: "drep_new",
          delegatedEpoch: 601,
        },
      ],
      skipDuplicates: true,
    });
    expect(mockEnsureDrepsExist).toHaveBeenCalledWith(
      prisma,
      expect.arrayContaining(["drep_old", "drep_new"])
    );
    expect(result).toEqual({
      currentEpoch: 602,
      lastProcessedEpoch: 600,
      maxDelegationEpoch: 601,
      drepsProcessed: 1,
      delegatorsProcessed: 1,
      statesUpdated: 1,
      changesInserted: 0,
      failed: [],
    });
  });

  it("selects all non-special dreps without voting power gating", async () => {
    const prisma = createPrismaMock({
      drepRows: [{ drepId: "drep_target" }],
    });
    mockListAllDrepDelegators.mockResolvedValue([]);

    await syncDrepDelegationChanges(prisma);

    expect(prisma.drep.findMany).toHaveBeenCalledWith({
      select: { drepId: true },
      where: {
        drepId: { notIn: ["drep_always_abstain", "drep_always_no_confidence"] },
      },
      orderBy: { drepId: "asc" },
    });
  });

  it("never clears an address solely because it is absent from a full scan", async () => {
    const prisma = createPrismaMock({
      existingStakeAddresses: ["stake_kept", "stake_stale"],
      existingStates: [
        {
          stakeAddress: "stake_kept",
          drepId: "drep_target",
          amount: BigInt(100),
          delegatedEpoch: 601,
        },
        {
          stakeAddress: "stake_stale",
          drepId: "drep_old",
          amount: BigInt(55),
          delegatedEpoch: 600,
        },
      ],
      drepRows: [{ drepId: "drep_target" }],
    });
    mockListAllDrepDelegators.mockResolvedValue([
      {
        stake_address: "stake_kept",
        amount: "100",
        epoch_no: 601,
      },
    ]);

    const result = await syncDrepDelegationChanges(prisma);

    expect(prisma.stakeDelegationState.updateMany).not.toHaveBeenCalled();
    expect(prisma.stakeDelegationChange.createMany).not.toHaveBeenCalled();
    expect(result.statesUpdated).toBe(0);
  });

  it("resolves duplicate stake conflicts deterministically using account history", async () => {
    const prisma = createPrismaMock({
      backfillStatus: {
        backfillCompletedAt: new Date(),
      },
      existingStakeAddresses: ["stake_dupe"],
      existingStates: [],
      drepRows: [{ drepId: "drep_a" }, { drepId: "drep_b" }],
    });

    mockListAllDrepDelegators.mockImplementation(async ({ drepId }: any) => {
      if (drepId === "drep_a") {
        return [{ stake_address: "stake_dupe", amount: "100", epoch_no: 601 }];
      }
      return [{ stake_address: "stake_dupe", amount: "100", epoch_no: 601 }];
    });
    mockGetAccountUpdateHistoryBatch.mockResolvedValue([
      {
        stake_address: "stake_dupe",
        action_type: "delegation_drep",
        epoch_no: 601,
        epoch_slot: 200,
        block_time: 1_700_000_000,
        delegated_drep: "drep_b",
      },
    ]);

    await syncDrepDelegationChanges(prisma);

    expect(prisma.stakeDelegationState.createMany).toHaveBeenCalledWith({
      data: [
        {
          stakeAddress: "stake_dupe",
          drepId: "drep_b",
          amount: BigInt(100),
          delegatedEpoch: 601,
        },
      ],
      skipDuplicates: true,
    });
  });

  it("blocks destructive clears on low-coverage snapshots", async () => {
    const existingStates = Array.from({ length: 300 }, (_, index) => ({
      stakeAddress: `stake_${index}`,
      drepId: "drep_old",
      amount: BigInt(10),
      delegatedEpoch: 600,
    }));
    const prisma = createPrismaMock({
      backfillStatus: { backfillCompletedAt: new Date() },
      existingStakeAddresses: existingStates.map((row) => row.stakeAddress),
      existingStates,
      drepRows: [{ drepId: "drep_target" }],
    });

    mockGetAccountInfoBatch.mockImplementation(async (addresses: string[]) =>
      addresses.map(stake_address => ({ stake_address, status: "registered", delegated_drep: "drep_target" }))
    );
    mockListAllDrepDelegators.mockResolvedValue(
      Array.from({ length: 10 }, (_, index) => ({
        stake_address: `stake_${index}`,
        amount: "100",
        epoch_no: 601,
      }))
    );

    const result = await syncDrepDelegationChanges(prisma);

    expect(prisma.stakeDelegationState.updateMany).not.toHaveBeenCalled();
    expect(prisma.syncStatus.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { jobName: "drep-delegation-clear-guard" },
        update: expect.objectContaining({
          lastResult: "error",
        }),
      })
    );
    expect(result.statesUpdated).toBe(10);
  });

  it("rejects repeated suspicious snapshots even with the same legacy fingerprint", async () => {
    const existingStates = Array.from({ length: 300 }, (_, index) => ({
      stakeAddress: `stake_${index}`,
      drepId: "drep_old",
      amount: BigInt(10),
      delegatedEpoch: 600,
    }));
    const prisma = createPrismaMock({
      backfillStatus: { backfillCompletedAt: new Date() },
      clearGuardStatus: {
        errorMessage: JSON.stringify({
          pendingConfirmation: true,
          fingerprint: "300|10|290",
        }),
      },
      existingStakeAddresses: existingStates.map((row) => row.stakeAddress),
      existingStates,
      drepRows: [{ drepId: "drep_target" }],
    });

    mockGetAccountInfoBatch.mockImplementation(async (addresses: string[]) =>
      addresses.map(stake_address => ({ stake_address, status: "registered", delegated_drep: "drep_target" }))
    );
    mockListAllDrepDelegators.mockResolvedValue(
      Array.from({ length: 10 }, (_, index) => ({
        stake_address: `stake_${index}`,
        amount: "100",
        epoch_no: 601,
      }))
    );

    await syncDrepDelegationChanges(prisma);

    expect(prisma.stakeDelegationState.updateMany).not.toHaveBeenCalled();
    expect(prisma.syncStatus.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { jobName: "drep-delegation-clear-guard" },
      update: expect.objectContaining({ lastResult: "error" }),
    }));
  });

  it("skips delegator count refresh when no DRep counts change", async () => {
    const prisma = createPrismaMock({
      existingStakeAddresses: ["stake_kept"],
      existingStates: [
        {
          stakeAddress: "stake_kept",
          drepId: "drep_target",
          amount: BigInt(100),
          delegatedEpoch: 601,
        },
      ],
      drepRows: [{ drepId: "drep_target" }],
    });
    mockListAllDrepDelegators.mockResolvedValue([
      {
        stake_address: "stake_kept",
        amount: "100",
        epoch_no: 601,
      },
    ]);

    const result = await syncDrepDelegationChanges(prisma);

    expect(mockRefreshDrepDelegatorCounts).not.toHaveBeenCalled();
    expect(result.statesUpdated).toBe(0);
  });

  it("fails closed on many failed requests", async () => {
    const drepRows = [
      { drepId: "drep_ok" },
      ...Array.from({ length: 11 }, (_, i) => ({ drepId: `drep_fail_${i}` })),
    ];
    const prisma = createPrismaMock({ drepRows });
    mockListAllDrepDelegators.mockImplementation(async ({ drepId }: any) => {
      if (drepId.startsWith("drep_fail")) {
        throw new Error("koios failure");
      }
      return [
        {
          stake_address: "stake_ok",
          amount: "100",
          epoch_no: 601,
        },
      ];
    });

    const result = await syncDrepDelegationChanges(prisma);

    expect(prisma.stakeDelegationState.createMany).not.toHaveBeenCalled();
    expect(prisma.stakeDelegationState.update).not.toHaveBeenCalled();
    expect(prisma.stakeDelegationState.updateMany).not.toHaveBeenCalled();
    expect(prisma.stakeDelegationChange.createMany).not.toHaveBeenCalled();
    expect(mockRefreshDrepDelegatorCounts).not.toHaveBeenCalled();
    expect(result.statesUpdated).toBe(0);
    expect(result.failed).toHaveLength(11);
  });

  it("aborts after even one failure, including the account sweep and cursors", async () => {
    const prisma = createPrismaMock({
      sweep: ["stake_stale"],
      drepRows: [{ drepId: "drep_ok" }, { drepId: "drep_fail" }],
      existingStates: [
        {
          stakeAddress: "stake_stale",
          drepId: "drep_old",
          amount: BigInt(10),
          delegatedEpoch: 600,
        },
      ],
    });
    mockGetAccountInfoBatch.mockResolvedValue([
      { stake_address: "stake_stale", status: "not registered", delegated_drep: null },
    ]);
    mockListAllDrepDelegators.mockImplementation(async ({ drepId }: any) => {
      if (drepId === "drep_fail") {
        throw new Error("koios failure");
      }
      return [
        {
          stake_address: "stake_ok",
          amount: "100",
          epoch_no: 601,
        },
      ];
    });

    const result = await syncDrepDelegationChanges(prisma);

    expect(prisma.stakeDelegationState.createMany).not.toHaveBeenCalled();
    expect(prisma.stakeDelegationState.updateMany).not.toHaveBeenCalled();
    expect(prisma.stakeDelegationChange.createMany).not.toHaveBeenCalled();
    expect(prisma.delegationSyncCheckpoint.update).not.toHaveBeenCalled();
    expect(mockRefreshDrepDelegatorCounts).not.toHaveBeenCalled();
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.drepId).toBe("drep_fail");
  });

  function sweepFixture(options: PrismaMockOptions = {}, n = 10) {
    const rows = Array.from({ length: n }, (_, i) => ({
      stakeAddress: "stake_" + i, drepId: "drep_target", amount: 100n, delegatedEpoch: 601,
    }));
    const prisma = createPrismaMock({
      existingStakeAddresses: rows.map(r => r.stakeAddress),
      existingStates: rows, sweep: ["stake_0"], ...options,
    });
    mockGetAccountInfoBatch.mockResolvedValue([
      { stake_address: "stake_0", status: "not registered", delegated_drep: null },
    ]);
    mockListAllDrepDelegators.mockResolvedValue(rows.slice(1).map(r => ({
      stake_address: r.stakeAddress, amount: "100", epoch_no: 601,
    })));
    return prisma;
  }

  it.each([
    [598, 599, 600, 1],
    [599, 599, 600, 0],
    [600, 599, 600, 0],
    [598, 600, 600, 0],
    [null, 599, 600, 0],
  ])("checks old epoch %s against retirement %s and re-registration %s before clearing a null account",
    async (epoch, retired, registered, expected) => {
      const prisma = sweepFixture({
        existingStates: Array.from({ length: 10 }, (_, i) => ({
          stakeAddress: "stake_" + i, drepId: "drep_target", amount: 100n,
          delegatedEpoch: i === 0 ? epoch : 601,
        })),
      });
      prisma.drepLifecycleEvent.findMany.mockResolvedValue([
        { drepId: "drep_target", action: "registration", epochNo: registered },
        { drepId: "drep_target", action: "registration", epochNo: 500 },
        { drepId: "drep_target", action: "deregistration", epochNo: retired },
      ]);
      mockGetAccountInfoBatch.mockResolvedValue([
        { stake_address: "stake_0", status: "registered", delegated_drep: null },
      ]);
      const result = await syncDrepDelegationChanges(prisma);
      expect(result.statesUpdated).toBe(expected);
      expect(result.changesInserted).toBe(expected);
      expect(result.clearsBlocked).toBeUndefined();
    });

  it.each(["deregistration", "registration"])(
    "does not create a stale listing that predates the last %s", async action => {
      const prisma = createPrismaMock({ backfillStatus: { backfillCompletedAt: new Date() } });
      prisma.drepLifecycleEvent.findMany.mockResolvedValue([
        { drepId: "drep_target", action, epochNo: 602 },
      ]);
      mockListAllDrepDelegators.mockResolvedValue([
        { stake_address: "stake_old", amount: "200", epoch_no: 580 },
      ]);
      const result = await syncDrepDelegationChanges(prisma);
      expect(result.statesUpdated).toBe(0);
      expect(prisma.stakeAddress.createMany).not.toHaveBeenCalled();
      expect(prisma.stakeDelegationChange.createMany).not.toHaveBeenCalled();
    });

  it("keeps contradictory retired listings out of writes but includes them in coverage", async () => {
    const prisma = sweepFixture();
    prisma.drepLifecycleEvent.findMany.mockResolvedValue([
      { drepId: "drep_target", action: "deregistration", epochNo: 602 },
    ]);
    mockGetAccountInfoBatch.mockResolvedValue([
      { stake_address: "stake_0", status: "registered", delegated_drep: null },
    ]);
    const result = await syncDrepDelegationChanges(prisma);
    expect(result.statesUpdated).toBe(0);
    expect(result.clearsBlocked).toBeUndefined();
    expect(prisma.stakeDelegationChange.createMany).not.toHaveBeenCalled();
  });

  it("commits a verified clearance with its history, using the old DRep as a precondition", async () => {
    const prisma = sweepFixture();
    const result = await syncDrepDelegationChanges(prisma);
    expect(result).toMatchObject({ statesUpdated: 1, changesInserted: 1 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.stakeDelegationState.updateMany).toHaveBeenCalledWith({
      where: { OR: [{ stakeAddress: "stake_0", drepId: "drep_target" }] },
      data: { drepId: null, amount: null, delegatedEpoch: null },
    });
    expect(prisma.stakeDelegationChange.createMany).toHaveBeenCalledWith({
      data: [{ stakeAddress: "stake_0", fromDrepId: "drep_target", toDrepId: "", delegatedEpoch: -1 }],
      skipDuplicates: true,
    });
  });

  it("never appends undelegation history when the coverage guard blocks", async () => {
    const prisma = sweepFixture({}, 300);
    mockListAllDrepDelegators.mockResolvedValue([]);
    await syncDrepDelegationChanges(prisma);
    expect(prisma.stakeDelegationState.updateMany).not.toHaveBeenCalled();
    expect(prisma.stakeDelegationChange.createMany).not.toHaveBeenCalled();
    expect(prisma.syncStatus.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { jobName: "drep-delegation-clear-guard" },
      update: expect.objectContaining({ itemsProcessed: 1, lastResult: "error" }),
    }));
  });

  it.each([
    { status: "registered", delegated_drep: null },
    { status: "not registered" },
    { status: "registered", delegated_drep: "drep_other" },
    { status: "registered", delegated_drep: "" },
  ])("preserves ambiguous or account-only state %o", async info => {
    const prisma = sweepFixture();
    mockGetAccountInfoBatch.mockResolvedValue([{ stake_address: "stake_0", ...info }]);
    const result = await syncDrepDelegationChanges(prisma);
    expect(result).toMatchObject({ statesUpdated: 0, changesInserted: 0 });
  });

  it("does not apply contradictory list and account observations", async () => {
    const prisma = sweepFixture();
    mockListAllDrepDelegators.mockResolvedValue([{ stake_address: "stake_0", amount: "200", epoch_no: 602 }]);
    await syncDrepDelegationChanges(prisma);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("does not stall sharding on an imported database without a regular backfill row", async () => {
    const prisma = sweepFixture({
      lastFull: new Date(), drepRows: Array.from({ length: 8 }, (_, i) => ({
        drepId: i ? "other_" + i : "drep_target",
      })),
    });
    await syncDrepDelegationChanges(prisma);
    expect(mockListAllDrepDelegators).toHaveBeenCalledTimes(1);
    expect(prisma.stakeDelegationState.updateMany).not.toHaveBeenCalled();
    expect(prisma.delegationSyncCheckpoint.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ drepShardIndex: 1 }),
    }));
  });

  it("does not advance the cursor or insert history after a concurrent reassignment", async () => {
    const prisma = sweepFixture();
    prisma.stakeDelegationState.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(syncDrepDelegationChanges(prisma)).rejects.toThrow("state changed");
    expect(prisma.stakeDelegationChange.createMany).not.toHaveBeenCalled();
    expect(prisma.delegationSyncCheckpoint.update).not.toHaveBeenCalled();
  });

  it("rejects incomplete account responses before writing", async () => {
    const prisma = sweepFixture();
    mockGetAccountInfoBatch.mockResolvedValue([]);
    await expect(syncDrepDelegationChanges(prisma)).rejects.toThrow("Incomplete Koios");
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.delegationSyncCheckpoint.update).not.toHaveBeenCalled();
  });

  it("does not resurrect a cleared address from an unconfirmed shard listing", async () => {
    const prisma = createPrismaMock({
      lastFull: new Date(),
      existingStakeAddresses: ["stake_inactive"],
      existingStates: [{ stakeAddress: "stake_inactive", amount: null, delegatedEpoch: null, drepId: null }],
    });
    mockListAllDrepDelegators.mockResolvedValue([
      { stake_address: "stake_inactive", amount: "50", epoch_no: 530 },
    ]);
    mockGetAccountInfoBatch.mockResolvedValue([
      { stake_address: "stake_inactive", status: "registered", delegated_drep: null },
    ]);
    const result = await syncDrepDelegationChanges(prisma);
    expect(result).toMatchObject({ statesUpdated: 0, changesInserted: 0, deferredConflicts: 1 });
  });

  it("does not treat an explicit abstention as an ordinary DRep", async () => {
    const prisma = sweepFixture();
    mockGetAccountInfoBatch.mockResolvedValue([
      { stake_address: "stake_0", status: "registered", delegated_drep: "drep_always_abstain" },
    ]);
    const result = await syncDrepDelegationChanges(prisma);
    expect(result).toMatchObject({ statesUpdated: 1, changesInserted: 1 });
    expect(prisma.stakeDelegationState.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.stakeDelegationState.createMany).not.toHaveBeenCalled();
  });
});
