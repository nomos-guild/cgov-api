const mockGetKoiosProposalList = jest.fn();
const mockKoiosGet = jest.fn();
const mockKoiosPost = jest.fn();
const mockGetKoiosPressureState = jest.fn();
const mockKoiosGetAll = jest.fn();

jest.mock("../src/services/koios", () => ({
  getKoiosProposalList: (...args: unknown[]) => mockGetKoiosProposalList(...args),
  koiosGet: (...args: unknown[]) => mockKoiosGet(...args),
  koiosPost: (...args: unknown[]) => mockKoiosPost(...args),
  koiosGetAll: (...args: unknown[]) => mockKoiosGetAll(...args),
  getKoiosPressureState: (...args: unknown[]) =>
    mockGetKoiosPressureState(...args),
  getKoiosMaxBodyBytes: () => 1024,
  KOIOS_PUBLIC_MAX_BODY_BYTES: 1024,
}));

import {
  chunkStakeAddressesForAccountInfo,
  getAccountInfoBatch,
  getAccountUpdateHistoryBatch,
  getCommitteeInfo,
  getCurrentEpochFromKoios,
  getTxCborBatch,
  getTxInfoBatch,
  getProposalVotingSummary,
  getDrepInfoBatchFromKoios,
  listAllDrepDelegators,
  listAllVotes,
  listAllDrepIds,
  listAllDrepUpdates,
  listAllPoolGroups,
  listProposals,
  listVotes,
} from "../src/services/governanceProvider";

describe("governanceProvider", () => {
  beforeEach(() => {
    mockGetKoiosProposalList.mockReset();
    mockKoiosGet.mockReset();
    mockKoiosPost.mockReset();
    mockGetKoiosPressureState.mockReset();
    mockKoiosGetAll.mockReset();
    mockGetKoiosPressureState.mockReturnValue({
      active: false,
      remainingMs: 0,
      observedErrors: 0,
      threshold: 10,
      windowMs: 60000,
    });
  });

  function buildRows<T>(count: number, createRow: (index: number) => T): T[] {
    return Array.from({ length: count }, (_, index) => createRow(index));
  }

  it("uses interactive proposal list cache when requested", async () => {
    mockGetKoiosProposalList.mockResolvedValue([{ proposal_id: "gov_action1" }]);

    const proposals = await listProposals({
      source: "test.proposals",
      interactiveCache: true,
    });

    expect(proposals).toEqual([{ proposal_id: "gov_action1" }]);
    expect(mockGetKoiosProposalList).toHaveBeenCalledWith({
      context: { source: "test.proposals" },
      interactiveCache: true,
      forceRefresh: undefined,
    });
  });

  it("builds proposal-scoped vote queries", async () => {
    mockKoiosGet.mockResolvedValue([{ vote_tx_hash: "vote-1" }]);

    const votes = await listVotes({
      proposalId: "gov_action1",
      minEpoch: 123,
      offset: 10,
      limit: 50,
      source: "test.votes",
    });

    expect(votes).toEqual([{ vote_tx_hash: "vote-1" }]);
    expect(mockKoiosGet).toHaveBeenCalledWith(
      "/vote_list",
      {
        limit: 50,
        offset: 10,
        order: "block_time.asc,vote_tx_hash.asc",
        proposal_id: "eq.gov_action1",
        epoch_no: "gte.123",
      },
      { source: "test.votes" }
    );
  });

  it("uses overlap-safe koiosGetAll flow for full vote-list scans", async () => {
    mockKoiosGetAll.mockResolvedValue([{ vote_tx_hash: "vote-1" }]);

    const votes = await listAllVotes({
      proposalId: "gov_action1",
      minEpoch: 123,
      source: "test.votes.all",
    });

    expect(votes).toEqual([{ vote_tx_hash: "vote-1" }]);
    expect(mockKoiosGetAll).toHaveBeenCalledWith(
      "/vote_list",
      {
        order: "block_time.asc,vote_tx_hash.asc",
        proposal_id: "eq.gov_action1",
        epoch_no: "gte.123",
      },
      { source: "test.votes.all" },
      expect.objectContaining({
        overlapRows: 200,
      })
    );
  });

  it("returns the first proposal voting summary row", async () => {
    const controller = new AbortController();
    mockKoiosGet.mockResolvedValue([
      { drep_active_yes_vote_power: "1" },
      { drep_active_yes_vote_power: "2" },
    ]);

    await expect(
      getProposalVotingSummary("gov_action1", {
        source: "test.summary",
        signal: controller.signal,
      })
    ).resolves.toEqual({ drep_active_yes_vote_power: "1" });
    expect(mockKoiosGet).toHaveBeenCalledWith(
      "/proposal_voting_summary?_proposal_id=gov_action1",
      undefined,
      { source: "test.summary", signal: controller.signal }
    );
  });

  it("returns committee info and current epoch through the shared provider", async () => {
    mockKoiosGet
      .mockResolvedValueOnce([{ members: [], quorum_numerator: 2, quorum_denominator: 3 }])
      .mockResolvedValueOnce([{ epoch_no: 555 }]);

    await expect(
      getCommitteeInfo({ source: "test.committee" })
    ).resolves.toEqual({
      members: [],
      quorum_numerator: 2,
      quorum_denominator: 3,
    });
    await expect(
      getCurrentEpochFromKoios({ source: "test.tip" })
    ).resolves.toBe(555);
  });

  it("posts batched drep info lookups", async () => {
    mockKoiosPost.mockResolvedValue([{ drep_id: "drep1" }]);

    await expect(
      getDrepInfoBatchFromKoios(["drep1"], { source: "test.drep-info" })
    ).resolves.toEqual([{ drep_id: "drep1" }]);
    expect(mockKoiosPost).toHaveBeenCalledWith(
      "/drep_info",
      { _drep_ids: ["drep1"] },
      { source: "test.drep-info" }
    );
  });

  it("retrieves paged drep ids through the shared provider", async () => {
    mockKoiosGet
      .mockResolvedValueOnce(
        buildRows(1000, (index) => ({ drep_id: `drep${index}` }))
      )
      .mockResolvedValueOnce([{ drep_id: "drep1000" }]);

    await expect(listAllDrepIds({ source: "test.drep-list" })).resolves.toEqual([
      ...buildRows(1000, (index) => `drep${index}`),
      "drep1000",
    ]);

    expect(mockKoiosGet).toHaveBeenNthCalledWith(
      1,
      "/drep_list",
      { order: "drep_id.asc", limit: 1000, offset: 0 },
      { source: "test.drep-list" }
    );
    expect(mockKoiosGet).toHaveBeenNthCalledWith(
      2,
      "/drep_list",
      { order: "drep_id.asc", limit: 1000, offset: 1000 },
      { source: "test.drep-list" }
    );
  });

  it("retrieves paged drep updates until the final short page", async () => {
    mockKoiosGet
      .mockResolvedValueOnce(
        buildRows(1000, (index) => ({
          drep_id: "drep1",
          update_tx_hash: `tx${index}`,
          block_time: 1_700_000_000 + index,
        }))
      )
      .mockResolvedValueOnce([
        {
          drep_id: "drep1",
          update_tx_hash: "tx1000",
          block_time: 1_700_001_000,
        },
      ]);

    const updates = await listAllDrepUpdates("drep1", {
      source: "test.drep-updates",
    });

    expect(updates).toHaveLength(1001);
    expect(mockKoiosGet).toHaveBeenNthCalledWith(
      1,
      "/drep_updates",
      {
        _drep_id: "drep1",
        order: "block_time.desc,update_tx_hash.desc",
        limit: 1000,
        offset: 0,
        select: "drep_id,action,block_time,update_tx_hash,meta_json",
      },
      { source: "test.drep-updates" }
    );
    expect(mockKoiosGet).toHaveBeenNthCalledWith(
      2,
      "/drep_updates",
      {
        _drep_id: "drep1",
        order: "block_time.desc,update_tx_hash.desc",
        limit: 1000,
        offset: 1000,
        select: "drep_id,action,block_time,update_tx_hash,meta_json",
      },
      { source: "test.drep-updates" }
    );
  });

  it("batches tx info lookups and preserves request body flags", async () => {
    const txHashes = buildRows(11, (index) => `tx${index}`);
    mockKoiosPost.mockResolvedValueOnce(
      txHashes.map((txHash) => ({ tx_hash: txHash }))
    );

    const rows = await getTxInfoBatch(txHashes, {
      includeMetadata: false,
      includeCerts: true,
      source: "test.tx-info",
    });

    expect(rows).toHaveLength(11);
    expect(mockKoiosPost).toHaveBeenCalledTimes(1);
    expect(mockKoiosPost).toHaveBeenCalledWith(
      "/tx_info",
      {
        _tx_hashes: txHashes,
        _metadata: false,
        _certs: true,
      },
      { source: "test.tx-info" }
    );
  });

  it("fits governance and CBOR requests within the public byte limit and deduplicates", async () => {
    const hashes = buildRows(25, index => index.toString(16).padStart(64, "0"));
    mockKoiosPost.mockResolvedValue([]);
    await getTxInfoBatch([...hashes, hashes[0]], { includeGovernance: true });
    await getTxCborBatch([...hashes, hashes[0]]);
    for (const endpoint of ["/tx_info", "/tx_cbor"]) {
      const calls = mockKoiosPost.mock.calls.filter(([url]) => url === endpoint);
      expect(calls.length).toBeGreaterThan(1);
      expect(calls.flatMap(([, body]) => body._tx_hashes)).toEqual(hashes);
      for (const [, body] of calls) {
        expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(1024);
        expect(body._governance).toBe(endpoint === "/tx_info" ? true : undefined);
      }
    }
  });

  it("keeps usable CBOR batches when another fails", async () => {
    const hashes = buildRows(20, index => index.toString(16).padStart(64, "0"));
    const row = { tx_hash: hashes[19], cbor: "deadbeef" };
    mockKoiosPost.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce([row]);
    expect(await getTxCborBatch(hashes)).toEqual([row]);
  });

  it("chunks account_info POST bodies under the public max-bytes limit", () => {
    const a = `a${"x".repeat(39)}`;
    const b = `b${"y".repeat(39)}`;
    const c = `c${"z".repeat(39)}`;
    const chunks = chunkStakeAddressesForAccountInfo([a, b, c], 90);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(
        Buffer.byteLength(JSON.stringify({ _stake_addresses: chunk }), "utf8")
      ).toBeLessThanOrEqual(90);
    }
  });

  it("posts account_info via Koios POST /account_info", async () => {
    mockKoiosPost.mockResolvedValueOnce([
      { stake_address: "stake_a", delegated_drep: "drep1", total_balance: "100" },
      { stake_address: "stake_b", delegated_drep: null, total_balance: "0" },
    ]);

    const rows = await getAccountInfoBatch(["stake_a", "stake_b"], {
      source: "test.account-info",
    });

    expect(rows).toHaveLength(2);
    expect(mockKoiosPost).toHaveBeenCalledTimes(1);
    expect(mockKoiosPost).toHaveBeenCalledWith(
      "/account_info",
      { _stake_addresses: ["stake_a", "stake_b"] },
      { source: "test.account-info" }
    );
  });

  it("pages account update history across combined stake-address result sets", async () => {
    mockKoiosPost
      .mockResolvedValueOnce(
        buildRows(1000, (index) => ({
          stake_address: index % 2 === 0 ? "stake_test1" : "stake_test2",
          action_type: "delegation_drep",
          epoch_no: index,
        }))
      )
      .mockResolvedValueOnce([
        {
          stake_address: "stake_test1",
          action_type: "delegation_drep",
          epoch_no: 1000,
        },
      ]);

    const rows = await getAccountUpdateHistoryBatch(
      ["stake_test1", "stake_test2"],
      { source: "test.account-history" }
    );

    expect(rows).toHaveLength(1001);
    expect(mockKoiosPost).toHaveBeenNthCalledWith(
      1,
      "/account_update_history?offset=0&limit=1000&order=epoch_no.asc,epoch_slot.asc,absolute_slot.asc,tx_hash.asc,stake_address.asc",
      { _stake_addresses: ["stake_test1", "stake_test2"] },
      { source: "test.account-history" }
    );
    expect(mockKoiosPost).toHaveBeenNthCalledWith(
      2,
      "/account_update_history?offset=1000&limit=1000&order=epoch_no.asc,epoch_slot.asc,absolute_slot.asc,tx_hash.asc,stake_address.asc",
      { _stake_addresses: ["stake_test1", "stake_test2"] },
      { source: "test.account-history" }
    );
    expect(mockKoiosPost).toHaveBeenNthCalledWith(
      3,
      "/account_update_history?offset=801&limit=1000&order=epoch_no.asc,epoch_slot.asc,absolute_slot.asc,tx_hash.asc,stake_address.asc",
      { _stake_addresses: ["stake_test1", "stake_test2"] },
      { source: "test.account-history" }
    );
  });

  it("uses overlap-safe koiosGetAll flow for drep delegators", async () => {
    mockKoiosGetAll.mockResolvedValue([{ stake_address: "stake_test1" }]);

    const rows = await listAllDrepDelegators({
      drepId: "drep1",
      source: "test.delegators",
    });

    expect(rows).toEqual([{ stake_address: "stake_test1" }]);
    expect(mockKoiosGetAll).toHaveBeenCalledWith(
      "/drep_delegators",
      {
        _drep_id: "drep1",
        order: "epoch_no.asc,stake_address.asc",
        select: "stake_address,amount,epoch_no",
      },
      { source: "test.delegators" },
      expect.objectContaining({
        overlapRows: 200,
      })
    );
  });

  it("retrieves the full pool groups dataset via koiosGetAll", async () => {
    const allRows = [
      ...buildRows(1000, (index) => ({
        pool_id_bech32: `pool${index}`,
        pool_group: `group${index}`,
      })),
      {
        pool_id_bech32: "pool1000",
        pool_group: "group1000",
      },
    ];
    mockKoiosGetAll.mockResolvedValueOnce(allRows);

    const rows = await listAllPoolGroups({ source: "test.pool-groups" });

    expect(rows).toHaveLength(1001);
    expect(mockKoiosGetAll).toHaveBeenCalledWith(
      "/pool_groups",
      { order: "pool_id_bech32.asc" },
      { source: "test.pool-groups" },
      expect.objectContaining({ pageDelayMs: expect.any(Number) })
    );
    expect(mockKoiosGet).not.toHaveBeenCalled();
  });

  it("probes Koios when pool groups count is an exact page multiple", async () => {
    mockKoiosGetAll.mockResolvedValueOnce(
      buildRows(1000, (index) => ({
        pool_id_bech32: `pool${index}`,
        pool_group: `group${index}`,
      }))
    );
    mockKoiosGet.mockResolvedValueOnce([]);

    const rows = await listAllPoolGroups({ source: "test.pool-groups" });

    expect(rows).toHaveLength(1000);
    expect(mockKoiosGet).toHaveBeenCalledWith(
      "/pool_groups",
      { order: "pool_id_bech32.asc", limit: 1, offset: 1000 },
      { source: "test.pool-groups" }
    );
  });

  it("rejects pool groups fetch when probe finds more rows after a full page", async () => {
    mockKoiosGetAll.mockResolvedValueOnce(
      buildRows(1000, (index) => ({
        pool_id_bech32: `pool${index}`,
        pool_group: `group${index}`,
      }))
    );
    mockKoiosGet.mockResolvedValueOnce([
      { pool_id_bech32: "pool1000", pool_group: "group1000" },
    ]);

    await expect(
      listAllPoolGroups({ source: "test.pool-groups" })
    ).rejects.toThrow(/truncated at 1000 rows/);
  });
});
