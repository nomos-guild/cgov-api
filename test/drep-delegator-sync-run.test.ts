import { runDrepDelegatorSyncWithDailyRetry } from "../src/services/ingestion/drep-delegator-sync-run";
import { syncDrepDelegationChanges } from "../src/services/ingestion/delegation-sync.service";
import { refreshMigrationAggregateWithResilience } from "../src/services/ingestion/migration-aggregate.service";

jest.mock("../src/services/ingestion/delegation-sync.service", () => ({
  syncDrepDelegationChanges: jest.fn(),
}));
jest.mock("../src/services/ingestion/migration-aggregate.service", () => ({
  refreshMigrationAggregateWithResilience: jest.fn(),
}));
jest.mock("../src/services/snapshot.service", () => ({ snapshotService: {} }));
jest.mock("../src/services/prisma", () => ({ prisma: {} }));

const sync = jest.mocked(syncDrepDelegationChanges);
const refresh = jest.mocked(refreshMigrationAggregateWithResilience);
const db = {} as Parameters<typeof runDrepDelegatorSyncWithDailyRetry>[0];
const success = {
  currentEpoch: 620, lastProcessedEpoch: 618, maxDelegationEpoch: 619,
  drepsProcessed: 1, delegatorsProcessed: 100, statesUpdated: 2,
  changesInserted: 1, failed: [],
};
const failed = {
  ...success, statesUpdated: 0, changesInserted: 0,
  failed: [{ drepId: "drep_a", error: "timeout" }],
};

beforeEach(() => {
  jest.resetAllMocks();
  refresh.mockResolvedValue({ fromEpoch: 0, rowsWritten: 0, durationMs: 1 });
});

it("skips aggregate work when the retry also fails", async () => {
  sync.mockResolvedValue(failed);
  await expect(runDrepDelegatorSyncWithDailyRetry(db)).resolves.toMatchObject({
    lockResult: "partial", itemsProcessed: 0,
  });
  expect(sync).toHaveBeenCalledTimes(2);
  expect(refresh).not.toHaveBeenCalled();
});

it("refreshes once after a successful retry", async () => {
  sync.mockResolvedValueOnce(failed).mockResolvedValueOnce(success);
  await expect(runDrepDelegatorSyncWithDailyRetry(db)).resolves.toMatchObject({
    lockResult: "success", itemsProcessed: 3,
  });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it.each([{ clearsBlocked: true }, { deferredConflicts: 1 }])(
  "reports deferred observations as partial without repeating the scan %o", async flags => {
    sync.mockResolvedValue({ ...success, ...flags });
    await expect(runDrepDelegatorSyncWithDailyRetry(db)).resolves.toMatchObject({
      lockResult: "partial", itemsProcessed: 3,
    });
    expect(sync).toHaveBeenCalledTimes(1);
  }
);
