import type { Prisma } from "@prisma/client";
import { syncEpochTotals } from "../src/services/ingestion/epoch-totals.service";
import { listAllDrepDelegators, listDrepVotingPowerHistory } from "../src/services/governanceProvider";

jest.mock("../src/services/governanceProvider", () => ({
  getAllPoolVotingPowerHistoryForEpoch: async () => [],
  getDrepEpochSummary: async () => null,
  getEpochInfo: async () => null,
  getTotalsForEpoch: async () => ({}),
  listAllDrepDelegators: jest.fn(),
  listDrepVotingPowerHistory: jest.fn(),
}));
jest.mock("../src/services/ingestion/sync-utils", () => ({ toBigIntOrNull: () => null }));
jest.mock("../src/services/ingestion/dbSession", () => ({
  withIngestionDbWrite: (_db: unknown, _operation: string, fn: () => unknown) => fn(),
}));

const lists = listAllDrepDelegators as jest.Mock;
const power = listDrepVotingPowerHistory as jest.Mock;
const saved = {
  drepAlwaysAbstainDelegatorCount: 12,
  drepAlwaysNoConfidenceDelegatorCount: 3,
  drepAlwaysAbstainVotingPower: 44n,
  drepAlwaysNoConfidenceVotingPower: 9n,
};

function fixture(expiresAt: Date | null, existing: object | null = saved, isRunning = true) {
  const epochTotals = {
    findUnique: jest.fn().mockResolvedValue(existing),
    update: jest.fn(),
    create: jest.fn(),
  };
  const syncStatus = { findUnique: jest.fn().mockResolvedValue({ isRunning, expiresAt }) };
  const db = { epochTotals, syncStatus } as unknown as Prisma.TransactionClient;
  return { run: () => syncEpochTotals(db, 676), epochTotals, syncStatus };
}

beforeEach(() => {
  lists.mockReset().mockResolvedValue([{ stake_address: "stake1" }]);
  power.mockReset().mockResolvedValue([{ amount: "10" }]);
});

it("fetches both counts when a stopped worker left an expired lease", async () => {
  const { run, syncStatus, epochTotals } = fixture(new Date(Date.now() - 10000));
  const result = await run();
  expect(syncStatus.findUnique).toHaveBeenCalledWith(expect.objectContaining({
    select: { isRunning: true, expiresAt: true },
  }));
  expect(lists).toHaveBeenCalledTimes(2);
  expect(result.drepAlwaysAbstainDelegatorCount).toBe(1);
  expect(epochTotals.update.mock.calls[0][0].data.drepAlwaysNoConfidenceDelegatorCount).toBe(1);
});

it.each([null, new Date(Date.now() + 600000)])("respects a running lease with expiry %s", async expiry => {
  const { run, epochTotals } = fixture(expiry);
  const result = await run();
  expect(lists).not.toHaveBeenCalled();
  expect(result.drepAlwaysAbstainDelegatorCount).toBe(12);
  expect(result.drepAlwaysNoConfidenceDelegatorCount).toBe(3);
  const data = epochTotals.update.mock.calls[0][0].data;
  expect(data.drepAlwaysAbstainDelegatorCount).toBeUndefined();
  expect(data.drepAlwaysNoConfidenceDelegatorCount).toBeUndefined();
  expect(data.drepAlwaysNoConfidenceVotingPower).toBe(10n);
});

it("keeps unknown counts null on first insert and accepts later real zeroes", async () => {
  const first = fixture(null, null);
  await first.run();
  const row = first.epochTotals.create.mock.calls[0][0].data;
  expect(row.drepAlwaysAbstainDelegatorCount).toBeNull();
  lists.mockResolvedValue([]);
  power.mockResolvedValue([{ amount: "0" }]);
  const next = fixture(null, row, false);
  await next.run();
  const data = next.epochTotals.update.mock.calls[0][0].data;
  expect(data.drepAlwaysAbstainDelegatorCount).toBe(0);
  expect(data.drepAlwaysNoConfidenceVotingPower).toBe(0n);
});

it("preserves counts and power after provider failure without rewriting an unchanged row", async () => {
  const first = fixture(null, null, false);
  await first.run();
  const original = { ...first.epochTotals.create.mock.calls[0][0].data, ...saved };
  lists.mockRejectedValue(new Error("timeout"));
  const next = fixture(null, original, false);
  expect(await next.run()).toMatchObject(saved);
  expect(next.epochTotals.update).not.toHaveBeenCalled();
});

it("does not overwrite known power with a fabricated zero for empty history", async () => {
  power.mockResolvedValue([]);
  const { run, epochTotals } = fixture(null, saved, false);
  expect((await run()).drepAlwaysAbstainVotingPower).toBe(44n);
  expect(epochTotals.update.mock.calls[0][0].data.drepAlwaysAbstainVotingPower).toBeUndefined();
});
