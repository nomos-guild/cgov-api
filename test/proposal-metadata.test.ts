import { ingestProposalData } from "../src/services/ingestion/proposal.service";
import { fetchJsonWithBrowserLikeClient } from "../src/services/remoteMetadata.service";
import { fetchTxMetadataByHash } from "../src/services/txMetadata.service";

jest.mock("../src/services/prisma", () => ({
  prisma: {},
  getDbPressureState: () => ({ active: false }),
}));
jest.mock("../src/services/remoteMetadata.service", () => ({ fetchJsonWithBrowserLikeClient: jest.fn() }));
jest.mock("../src/services/txMetadata.service", () => ({ fetchTxMetadataByHash: jest.fn() }));
jest.mock("../src/services/ingestion/proposalPipeline", () => ({
  runProposalDownstreamPipeline: jest.fn(async () => ({
    votes: { success: true, stats: {} }, votingPower: { success: true },
  })),
}));

const remote = fetchJsonWithBrowserLikeClient as jest.Mock;
const survey = fetchTxMetadataByHash as jest.Mock;
const raw = { body: { title: "Title", abstract: "Summary", rationale: "Reasons" } };
const active = {
  status: "ACTIVE", title: "Good", description: "Existing", rationale: "Keep",
  metadata: null, linkedSurveyTxId: "a".repeat(64), surveyDetails: "{}",
};
const anchor = { meta_url: "ipfs://example", meta_hash: "b".repeat(64) };

async function sync(existing: unknown, meta_json?: object) {
  const proposal = {
    findUnique: jest.fn().mockResolvedValue(existing),
    upsert: jest.fn().mockResolvedValue({ id: 1, proposalId: "gov1", status: "ACTIVE" }),
  };
  const result = await ingestProposalData({
    proposal_id: "gov1", proposal_tx_hash: "tx1", proposal_index: 0,
    proposal_type: "InfoAction", proposed_epoch: 490, expiration: 510,
    ...anchor, meta_json,
  }, { currentEpoch: 500, db: { proposal } as any });
  expect(result.success).toBe(true);
  return proposal.upsert.mock.calls[0][0];
}

beforeEach(() => {
  remote.mockReset();
  survey.mockReset();
});

it.each([null, "<html>Just a moment...</html>", { body: {} }, { error: "denied" }])(
  "continues status and vote sync without erasing existing fields for %j", async response => {
    remote.mockResolvedValue(response);
    const { update } = await sync({ ...active, metadata: '{"body":{"title":"Good"}}' });
    expect(update.status).toBe("ACTIVE");
    for (const key of ["title", "description", "rationale", "metadata", "linkedSurveyTxId", "surveyDetails"]) {
      expect(update).not.toHaveProperty(key);
    }
  }
);

it("fills missing text from saved metadata without HTTP or overwriting good fields", async () => {
  const { update } = await sync({ ...active, title: "Untitled Proposal", metadata: JSON.stringify(raw) });
  expect(update.title).toBe("Title");
  expect(update).not.toHaveProperty("description");
  expect(remote).not.toHaveBeenCalled();
});

it("uses complete Koios JSON before requesting a gateway", async () => {
  const { create } = await sync(null, raw);
  expect(create.metadata).toBe(JSON.stringify(raw));
  expect(remote).not.toHaveBeenCalled();
});

it("backfills missing data on recovery and passes the expected hash", async () => {
  remote.mockResolvedValue(raw);
  const { update } = await sync({ ...active, title: "Untitled Proposal", linkedSurveyTxId: null }, { body: {} });
  expect(remote).toHaveBeenCalledWith(anchor.meta_url, "proposal", anchor.meta_hash);
  expect(update).toMatchObject({ title: "Title", metadata: JSON.stringify(raw) });
});

it("keeps partial inline text on a timeout without overwriting an existing document", async () => {
  remote.mockRejectedValue(new Error("timeout"));
  const { update } = await sync({ ...active, description: null, metadata: '{"body":{"title":"Good"}}' },
    { body: { title: "Untitled Proposal", abstract: "Detail" } });
  expect(update.description).toBe("Detail");
  expect(update).not.toHaveProperty("title");
  expect(update).not.toHaveProperty("metadata");
});

it("preserves a survey-only anchor when its transaction lookup fails", async () => {
  const link = { kind: "cardano-governance-survey-link", specVersion: "1.0.0", surveyTxId: active.linkedSurveyTxId };
  remote.mockResolvedValue(link);
  survey.mockRejectedValue(new Error("Koios unavailable"));
  const { create, update } = await sync(null);
  expect(create.linkedSurveyTxId).toBe(link.surveyTxId);
  expect(update).not.toHaveProperty("surveyDetails");
  expect(survey).toHaveBeenCalledTimes(1);
});
