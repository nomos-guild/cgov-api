import express from "express";
import request from "supertest";
import { getProposals } from "../src/controllers/data/getProposals";
import { koiosGet, koiosGetAll } from "../src/services/koios";

jest.mock("../src/services/koios", () => ({ koiosGet: jest.fn(), koiosGetAll: jest.fn() }));

const app = express().get("/data/proposals", getProposals);
const row = {
  proposal_id: "gov_action1test", proposal_tx_hash: "tx", proposal_index: 2,
  proposal_type: "TreasuryWithdrawals",
  withdrawal: [{ amount: "9007199254740993" }, { amount: "5" }],
};

beforeEach(() => jest.clearAllMocks());

it("fetches every page by default and maps action types and exact lovelace totals", async () => {
  jest.mocked(koiosGetAll).mockResolvedValue([row, { ...row, proposal_type: "NewCommittee" }]);
  const result = await request(app).get("/data/proposals?count=1").expect(200);
  expect(koiosGetAll).toHaveBeenCalledWith("/proposal_list", expect.objectContaining({
    select: expect.stringContaining("block_time"),
    order: "block_time.asc,proposal_tx_hash.asc,proposal_index.asc",
  }), expect.anything());
  expect(koiosGet).not.toHaveBeenCalled();
  expect(result.body).toEqual([
    { id: "gov_action1test", tx_hash: "tx", cert_index: 2, governance_type: "treasury_withdrawals",
      withdrawalAmount: "9007199254740998" },
    { id: "gov_action1test", tx_hash: "tx", cert_index: 2, governance_type: "new_committee",
      withdrawalAmount: null },
  ]);
});

it.each([[3, 12, 12, 24], [2, 200, 100, 100], [0, 1, 1, 0]])(
  "maps page %i count %i to Koios limits", async (page, count, limit, offset) => {
    jest.mocked(koiosGet).mockResolvedValue([]);
    await request(app).get(`/data/proposals?page=${page}&count=${count}&order=desc`).expect(200, []);
    expect(koiosGetAll).not.toHaveBeenCalled();
    expect(koiosGet).toHaveBeenCalledWith("/proposal_list", expect.objectContaining({
      order: "block_time.desc,proposal_tx_hash.desc,proposal_index.desc", limit, offset,
    }), expect.anything());
  }
);
