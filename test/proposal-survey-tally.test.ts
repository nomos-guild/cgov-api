const mockGetTxInfoBatch = jest.fn();
const mockGetTxCborBatch = jest.fn();

jest.mock("../src/services/governanceProvider", () => ({
  getTxInfoBatch: (...args: unknown[]) => mockGetTxInfoBatch(...args),
  getTxCborBatch: (...args: unknown[]) => mockGetTxCborBatch(...args),
}));

import { bech32 } from "bech32";
import { VoterType } from "@prisma/client";
import type { SurveyLinkedActionId, SurveyTallyVote } from "../src/libs/surveyMetadata";
import { enrichSurveyTallyVotes } from "../src/services/proposalSurveyTally.service";

const drep = "drep1ygrnrg598f38xxg83cg6hudq209w0t578lq9ceh9np99d8cgn67wp";
const drepHash = "0731a2853a627319078e11abf1a053cae7ae9e3fc05c66e5984a569f";

function makeVote(overrides: Partial<SurveyTallyVote> = {}): SurveyTallyVote {
  return {
    txHash: "vote-tx-1",
    voterType: VoterType.DREP,
    voterId: drep,
    metadataPosition: 3,
    ...overrides,
  };
}

describe("proposalSurveyTally.service", () => {
  const linkedActionId: SurveyLinkedActionId = {
    txId: "3792d77e877afd9f84851f4465844a3951a55bb55029cbc9b41507b991986ced",
    govActionIx: 0,
  };
  const procedure = {
    voter_role: "DRep", voter: drep, voter_hex: drepHash, vote: "Abstain",
    proposal_tx_hash: linkedActionId.txId, proposal_index: linkedActionId.govActionIx,
  };

  beforeEach(() => {
    mockGetTxInfoBatch.mockReset();
    mockGetTxCborBatch.mockReset().mockResolvedValue([]);
  });

  it("enriches votes with tx slot/index data and linked evidence from Koios tx info", async () => {
    mockGetTxInfoBatch.mockResolvedValue([
      {
        tx_hash: "vote-tx-1",
        absolute_slot: 123456,
        tx_block_index: 7,
        voting_procedures: [procedure],
      },
    ]);

    const [enrichedVote] = await enrichSurveyTallyVotes(
      [makeVote({ txHash: "vote-tx-1", metadataPosition: 5 })],
      linkedActionId
    );

    expect(mockGetTxInfoBatch).toHaveBeenCalledWith(
      ["vote-tx-1"], expect.objectContaining({ includeGovernance: true })
    );
    expect(mockGetTxCborBatch).not.toHaveBeenCalled();
    expect(enrichedVote).toEqual(
      expect.objectContaining({
        txHash: "vote-tx-1",
        voterId: drep,
        absoluteSlot: 123456,
        txBlockIndex: 7,
        metadataPosition: 5,
        responseCredential: drep,
        linkedVoteEvidence: {
          valid: true,
          errors: [],
          responderRole: "DRep",
          responseCredential: drep,
          linkedActionId,
        },
      })
    );
  });

  it.each([
    [VoterType.DREP, "DRep", "02", drepHash, drep],
    [VoterType.SPO, "SPO", "04", "1b2523e031e0efe6e5fe0edf8c82fd51abf33a1a2feedad5456ef4d9",
      "pool1rvjj8cp3urh7de07pm0ceqha2x4lxws69lhd4429dm6djfjsy4l"],
    [VoterType.CC, "CC", "00", "68bb0b4276021f82364056aa9f4d38ba5ac59b26c166cbeaa9408746",
      "cc_hot1qf5tkz6zwcpplq3kgpt2486d8za943vmymqkdjl249qgw3s2y5r9y"],
  ] as const)("decodes real Mesh voting procedures for %s from Koios CBOR",
    async (voterType, responderRole, tag, hash, voterId) => {
    mockGetTxInfoBatch.mockResolvedValue([
      {
        tx_hash: "vote-tx-fallback",
        absolute_slot: 999,
        tx_block_index: 2,
        voting_procedures: null,
      },
    ]);
    // Minimal Conway body, one voter and one action. Exercise the installed decoder.
    const cbor = `84a400800180020013a182${tag}581c${hash}a1825820${linkedActionId.txId}008201f6a0f5f6`;
    mockGetTxCborBatch.mockResolvedValue([{ tx_hash: "vote-tx-fallback", cbor }]);

    const [enrichedVote] = await enrichSurveyTallyVotes(
      [makeVote({ txHash: "vote-tx-fallback", voterType, voterId })],
      linkedActionId
    );

    expect(mockGetTxCborBatch).toHaveBeenCalledWith(["vote-tx-fallback"], expect.anything());
    expect(enrichedVote).toEqual(
      expect.objectContaining({
        absoluteSlot: 999,
        txBlockIndex: 2,
        linkedVoteEvidence: {
          valid: true,
          errors: [],
          responderRole,
          responseCredential: voterId,
          linkedActionId,
        },
      })
    );
  });

  it("warns when governance data and CBOR are not inspectable", async () => {
    mockGetTxInfoBatch.mockResolvedValue([
      {
        tx_hash: "vote-tx-warning",
        absolute_slot: null,
        tx_block_index: null,
        voting_procedures: [],
      },
    ]);
    mockGetTxCborBatch.mockResolvedValue([{ tx_hash: "vote-tx-warning", cbor: "ff" }]);

    const [enrichedVote] = await enrichSurveyTallyVotes(
      [
        makeVote({
          txHash: "vote-tx-warning",
          voterId: "drep_vote_list",
          metadataPosition: undefined,
        }),
      ],
      linkedActionId
    );

    expect(enrichedVote).toEqual(
      expect.objectContaining({
        metadataPosition: 0,
        responseCredential: "drep_vote_list",
        linkedVoteEvidence: {
          valid: true,
          errors: [],
          warnings: [
            "Linked vote transaction body could not be inspected for voting_procedures; cgov-api fell back to Koios vote_list identity for this response.",
          ],
          responderRole: "DRep",
          responseCredential: "drep_vote_list",
          linkedActionId: null,
        },
      })
    );
  });

  it("keeps voter identity mismatch failures when tx-body voter disagrees with Koios vote_list", async () => {
    mockGetTxInfoBatch.mockResolvedValue([
      {
        tx_hash: "vote-tx-mismatch",
        voting_procedures: [procedure],
      },
    ]);

    const [enrichedVote] = await enrichSurveyTallyVotes(
      [
        makeVote({
          txHash: "vote-tx-mismatch",
          voterId: "drep_vote_list",
        }),
      ],
      linkedActionId
    );

    expect(enrichedVote.linkedVoteEvidence).toEqual({
      valid: false,
      errors: [
        "Koios vote_list identity does not match the transaction voting_procedures voter.",
      ],
      responderRole: "DRep",
      responseCredential: drep,
      linkedActionId,
    });
    expect(enrichedVote.responseCredential).toBe(drep);
  });

  it("normalizes legacy IDs and batches only missing or malformed procedures", async () => {
    const legacy = bech32.encode("drep", bech32.toWords(Buffer.from(drepHash, "hex")));
    mockGetTxInfoBatch.mockResolvedValue([
      { tx_hash: "ok", voting_procedures: [procedure] },
      { tx_hash: "bad", voting_procedures: [procedure, {}] },
    ]);
    const rows = await enrichSurveyTallyVotes(
      ["ok", "bad", "absent", "bad"].map(txHash => makeVote({ txHash, voterId: legacy })), linkedActionId
    );
    expect(mockGetTxCborBatch).toHaveBeenCalledTimes(1);
    expect(mockGetTxCborBatch).toHaveBeenCalledWith(["bad", "absent"], expect.anything());
    expect(rows[0].linkedVoteEvidence).toMatchObject({ valid: true, responseCredential: drep, linkedActionId });
    expect(rows[1].linkedVoteEvidence?.warnings).toHaveLength(1);
  });

  it("does not replace multi-action or mismatching evidence with a fallback", async () => {
    mockGetTxInfoBatch.mockResolvedValue([{
      tx_hash: "vote-tx-1", voting_procedures: [{ ...procedure, proposal_index: 3 }, procedure],
    }]);
    const [row] = await enrichSurveyTallyVotes([makeVote()], linkedActionId);
    expect(row.linkedVoteEvidence?.valid).toBe(false);
    expect(row.linkedVoteEvidence?.errors).toHaveLength(2);
    expect(mockGetTxCborBatch).not.toHaveBeenCalled();
  });
});
