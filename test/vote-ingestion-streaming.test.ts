const mockListVotes = jest.fn();
const mockEnsureVoterExists = jest.fn();
const mockPreloadVotersForVotes = jest.fn();
const mockGetKoiosPressureState = jest.fn();
const mockShouldFailFastForDb = jest.fn();
const mockRecordDbFailureForFailFast = jest.fn();

jest.mock("../src/services/governanceProvider", () => ({
  listVotes: (...args: unknown[]) => mockListVotes(...args),
}));

jest.mock("../src/services/ingestion/voterIngestion.service", () => ({
  ensureVoterExists: (...args: unknown[]) => mockEnsureVoterExists(...args),
  preloadVotersForVotes: (...args: unknown[]) =>
    mockPreloadVotersForVotes(...args),
}));

jest.mock("../src/services/koios", () => ({
  getKoiosPressureState: (...args: unknown[]) => mockGetKoiosPressureState(...args),
}));

jest.mock("../src/services/remoteMetadata.service", () => ({
  fetchMetadataDocument: jest.fn(),
}));

jest.mock("../src/services/txMetadata.service", () => ({
  fetchTxMetadataByHash: jest.fn(),
}));

jest.mock("../src/services/ingestion/dbFailFast", () => ({
  shouldFailFastForDb: (...args: unknown[]) => mockShouldFailFastForDb(...args),
  recordDbFailureForFailFast: (...args: unknown[]) =>
    mockRecordDbFailureForFailFast(...args),
}));

jest.mock("../src/services/prisma", () => ({
  prisma: {
    syncStatus: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
    },
  },
  withDbRead: jest.fn(async (_scope: string, operation: () => Promise<unknown>) =>
    operation()
  ),
  withDbWrite: jest.fn(async (_scope: string, operation: () => Promise<unknown>) =>
    operation()
  ),
}));

import {
  createVoteIngestionRunCache,
  ingestVotesForProposal,
} from "../src/services/ingestion/vote.service";
import { prisma, withDbRead, withDbWrite } from "../src/services/prisma";
import { fetchMetadataDocument } from "../src/services/remoteMetadata.service";
import { blake2bHex } from "blakejs";

function createDbMock() {
  return {
    $transaction: jest.fn(),
    proposal: {
      findUnique: jest.fn().mockResolvedValue({ linkedSurveyTxId: null }),
    },
    drep: {
      findUnique: jest.fn().mockResolvedValue({ votingPower: BigInt(100) }),
    },
    sPO: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    cC: {
      update: jest.fn().mockResolvedValue({}),
    },
    onchainVote: {
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn().mockResolvedValue({}),
    },
    syncStatus: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({}),
    },
  } as any;
}

describe("vote ingestion streaming/preload behavior", () => {
  beforeEach(() => {
    mockListVotes.mockReset();
    mockEnsureVoterExists.mockReset();
    mockPreloadVotersForVotes.mockReset();
    mockGetKoiosPressureState.mockReset();
    mockShouldFailFastForDb.mockReset();
    mockRecordDbFailureForFailFast.mockReset();

    mockGetKoiosPressureState.mockReturnValue({ active: false });
    mockShouldFailFastForDb.mockReturnValue(false);
    mockPreloadVotersForVotes.mockResolvedValue(
      new Map([
        ["DRep:drep1", { voterId: "drep1", created: false, updated: false }],
      ])
    );
    (prisma as any).syncStatus.findUnique.mockReset();
    (prisma as any).syncStatus.upsert.mockReset();
    (prisma as any).syncStatus.findUnique.mockResolvedValue(null);
    (prisma as any).syncStatus.upsert.mockResolvedValue({});
    (withDbRead as jest.Mock).mockClear();
    (withDbWrite as jest.Mock).mockClear();
  });

  it("reuses only the matching stored rationale and preserves it on a gateway failure", async () => {
    const db = createDbMock();
    const read = fetchMetadataDocument as jest.Mock;
    read.mockReset().mockResolvedValue(null);
    const anchorUrl = "ipfs://example";
    const rationale = JSON.stringify({ body: { comment: "Good" } });
    db.onchainVote.findMany.mockResolvedValue([
      { id: "tx1:proposal1:DREP:drep1", anchorUrl, anchorHash: "one", rationale },
      { id: "tx2:proposal1:DREP:drep1", anchorUrl, anchorHash: "old", rationale },
    ]);
    const vote = { proposal_id: "proposal1", voter_role: "DRep", voter_id: "drep1",
      vote: "Yes", meta_url: anchorUrl } as const;
    const result = await ingestVotesForProposal("proposal1", db, undefined, {
      prefetchedVotes: [
        { ...vote, vote_tx_hash: "tx1", meta_hash: "one" },
        { ...vote, vote_tx_hash: "tx2", meta_hash: "two" },
        { ...vote, vote_tx_hash: "tx3", meta_json: { body: { comment: "Inline" } } },
      ], useCache: false,
    });
    expect(result.success).toBe(true);
    expect(db.onchainVote.findMany).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(anchorUrl, "vote", "two");
    expect(db.onchainVote.upsert).toHaveBeenCalledTimes(3);
    for (const [{ create, update }] of db.onchainVote.upsert.mock.calls) {
      if (update.txHash === "tx3") expect(create.rationale).toContain("Inline");
      expect(update.rationale).toBeUndefined();
      expect(update.anchorHash).toBeUndefined();
    }
  });

  it("rejects malformed prefetched rows before voter or metadata work and still processes valid votes", async () => {
    const db = createDbMock();
    const valid = { proposal_id: "proposal1", vote_tx_hash: "tx-valid", voter_role: "DRep",
      voter_id: "drep1", vote: "Abstain" };
    const invalid = [
      null, { vote: "Maybe" }, { vote: null }, { voter_role: "Unknown" },
      { voter_id: "" }, { vote_tx_hash: "" }, { proposal_id: "other" },
    ].map(fields => fields && { ...valid, ...fields, meta_url: "ipfs://invalid" });
    const result = await ingestVotesForProposal("proposal1", db, undefined, {
      prefetchedVotes: [...invalid, valid] as any,
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("7");
    expect(result.stats.votesProcessed).toBe(1);
    expect(db.onchainVote.findMany).not.toHaveBeenCalled();
    expect(db.onchainVote.upsert).toHaveBeenCalledTimes(1);
    expect(db.onchainVote.upsert.mock.calls[0][0].update.vote).toBe("ABSTAIN");
    expect(mockEnsureVoterExists).not.toHaveBeenCalled();
  });

  it("marks a malformed streamed vote partial and retries it on a subsequent sync", async () => {
    const db = createDbMock();
    const vote = { proposal_id: "proposal1", vote_tx_hash: "tx", voter_role: "DRep",
      voter_id: "drep1", vote: "Unexpected", block_time: 10 };
    mockListVotes.mockResolvedValueOnce([vote]).mockResolvedValue([]);
    const first = await ingestVotesForProposal("proposal1", db);
    expect(first.success).toBe(false);
    expect(mockPreloadVotersForVotes).not.toHaveBeenCalled();
    expect(db.onchainVote.upsert).not.toHaveBeenCalled();
    expect(db.syncStatus.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      update: expect.objectContaining({ lastResult: "partial", backfillCursor: null }),
    }));
    mockListVotes.mockResolvedValueOnce([{ ...vote, vote: "No" }]);
    expect((await ingestVotesForProposal("proposal1", db)).success).toBe(true);
    expect(db.onchainVote.upsert).toHaveBeenCalledTimes(1);
    expect(db.onchainVote.upsert.mock.calls[0][0].update.vote).toBe("NO");
  });

  it("only replaces rationales from verified inline data without a lookup", async () => {
    const db = createDbMock();
    const meta_json = { body: { comment: "Confirmed" } };
    const meta_hash = blake2bHex(Buffer.from(JSON.stringify(meta_json)), undefined, 32);
    const vote = { proposal_id: "proposal1", voter_role: "DRep", voter_id: "drep1",
      vote: "Yes", meta_json, meta_hash } as const;
    const result = await ingestVotesForProposal("proposal1", db, undefined, {
      prefetchedVotes: [
        { ...vote, vote_tx_hash: "verified" },
        { ...vote, vote_tx_hash: "conflict", meta_json: { body: { comment: "Wrong" } } },
        { ...vote, vote_tx_hash: "invalid", meta_json: { body: { error: "Unavailable" } } },
      ],
    });
    expect(result.success).toBe(true);
    expect(db.onchainVote.findMany).not.toHaveBeenCalled();
    expect(db.onchainVote.upsert).toHaveBeenCalledTimes(3);
    for (const [{ create, update }] of db.onchainVote.upsert.mock.calls) {
      expect(update.vote).toBe("YES");
      if (update.txHash === "verified") expect(update.rationale).toBe(JSON.stringify(meta_json));
      else expect(update.rationale).toBeUndefined();
      if (update.txHash === "invalid") expect(create.rationale).toBeUndefined();
    }
  });

  it("reuses a verified download for another vote without another read or rewriting matching text", async () => {
    const read = fetchMetadataDocument as jest.Mock;
    const json = JSON.stringify({ body: { comment: "Verified" } });
    const anchorHash = blake2bHex(Buffer.from(json), undefined, 32);
    const anchorUrl = "ipfs://shared";
    read.mockReset().mockResolvedValue({ data: JSON.parse(json), json, verified: true });
    const db = createDbMock();
    const vote = { proposal_id: "proposal1", voter_role: "DRep", voter_id: "drep1",
      vote: "Yes", meta_url: anchorUrl, meta_hash: anchorHash } as const;
    db.onchainVote.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: "bad:proposal1:DREP:drep1", anchorUrl, anchorHash, rationale: '{"body":{"comment":"Wrong"}}' },
      { id: "ok:proposal1:DREP:drep1", anchorUrl, anchorHash, rationale: json },
    ]);
    for (const ids of [["first"], ["bad", "ok"]]) {
      const result = await ingestVotesForProposal("proposal1", db, undefined, {
        prefetchedVotes: ids.map(vote_tx_hash => ({ ...vote, vote_tx_hash })),
      });
      expect(result.success).toBe(true);
    }
    expect(read).toHaveBeenCalledTimes(1);
    expect(db.onchainVote.findMany).toHaveBeenCalledTimes(2);
    expect(db.onchainVote.upsert).toHaveBeenCalledTimes(3);
    for (const [{ update }] of db.onchainVote.upsert.mock.calls) {
      expect(update.rationale).toBe(update.txHash === "ok" ? undefined : json);
    }
  });

  it("uses preloaded voters for prefetched vote windows", async () => {
    const db = createDbMock();
    mockPreloadVotersForVotes.mockResolvedValue(
      new Map([
        [
          "DRep:drep1",
          {
            voterId: "drep1",
            created: false,
            updated: false,
            votingPower: BigInt(333),
          },
        ],
      ])
    );

    const result = await ingestVotesForProposal("proposal1", db, undefined, {
      prefetchedVotes: [
        {
          vote_tx_hash: "tx1",
          voter_role: "DRep",
          voter_id: "drep1",
          vote: "Yes",
          epoch_no: 600,
          block_time: 1_700_000_000,
        },
        {
          vote_tx_hash: "tx2",
          voter_role: "DRep",
          voter_id: "drep1",
          vote: "No",
          epoch_no: 600,
          block_time: 1_700_000_010,
        },
      ] as any,
      useCache: false,
    });

    expect(result.success).toBe(true);
    expect(mockPreloadVotersForVotes).toHaveBeenCalledTimes(1);
    expect(mockEnsureVoterExists).not.toHaveBeenCalled();
    expect(db.onchainVote.upsert).toHaveBeenCalledTimes(2);
    expect(db.drep.findUnique).not.toHaveBeenCalled();
    expect(withDbRead).toHaveBeenCalledWith(
      "vote.ingest.proposal-context.proposal1",
      expect.any(Function)
    );
    expect(withDbWrite).toHaveBeenCalledWith(
      expect.stringMatching(/^vote\.ingest\.upsert\./),
      expect.any(Function)
    );
  });

  it("reconciles overlap windows without double processing duplicate votes", async () => {
    const db = createDbMock();
    mockListVotes
      .mockResolvedValueOnce([
        {
          vote_tx_hash: "tx1",
          voter_role: "DRep",
          voter_id: "drep1",
          vote: "Yes",
          epoch_no: 600,
          block_time: 100,
        },
        {
          vote_tx_hash: "tx2",
          voter_role: "DRep",
          voter_id: "drep1",
          vote: "No",
          epoch_no: 600,
          block_time: 101,
        },
      ])
      .mockResolvedValueOnce([
        {
          vote_tx_hash: "tx2",
          voter_role: "DRep",
          voter_id: "drep1",
          vote: "No",
          epoch_no: 600,
          block_time: 101,
        },
        {
          vote_tx_hash: "tx3",
          voter_role: "DRep",
          voter_id: "drep1",
          vote: "Yes",
          epoch_no: 600,
          block_time: 101,
        },
      ]);

    const result = await ingestVotesForProposal("proposal1", db, undefined, {
      useCache: false,
    });

    expect(result.success).toBe(true);
    expect(db.onchainVote.upsert).toHaveBeenCalledTimes(3);
    expect(mockListVotes).toHaveBeenCalledTimes(2);
    expect(mockListVotes).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ offset: 0, minBlockTime: undefined })
    );
    expect(mockListVotes).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ offset: 0, minBlockTime: 0 })
    );
  });

  it("returns the originating in-flight result to joiners", async () => {
    const db = createDbMock();
    const runCache = createVoteIngestionRunCache();
    const prefetchedVotes = [
      {
        vote_tx_hash: "tx-join",
        voter_role: "DRep",
        voter_id: "drep1",
        vote: "Yes",
        epoch_no: 600,
        block_time: 1_700_000_000,
      },
    ] as any;
    let releaseUpsert: () => void = () => undefined;
    let upsertBlocked = false;
    db.onchainVote.upsert.mockImplementation(
      () =>
        new Promise((resolve) => {
          upsertBlocked = true;
          releaseUpsert = () => resolve({});
        })
    );

    const first = ingestVotesForProposal("proposal1", db, undefined, {
      useCache: false,
      prefetchedVotes,
      runCache,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const joined = ingestVotesForProposal("proposal1", db, undefined, {
      useCache: false,
      prefetchedVotes,
      runCache,
    });

    expect(upsertBlocked).toBe(true);
    releaseUpsert();
    const [firstResult, joinedResult] = await Promise.all([first, joined]);

    expect(firstResult.success).toBe(true);
    expect(joinedResult.success).toBe(true);
    expect(joinedResult.stats.votesProcessed).toBe(1);
    expect(joinedResult.stats.votesUpserted).toBe(1);
  });
});

