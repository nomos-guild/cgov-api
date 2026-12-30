import { ingestProposalData } from "../src/services/ingestion/proposal.service";
import axios from "axios";
import { blake2bHex } from "blakejs";
import { fetchTxMetadataByHash } from "../src/services/txMetadata.service";

jest.mock("../src/services/prisma", () => ({
  prisma: {},
  getDbPressureState: () => ({ active: false }),
}));
jest.mock("axios", () => ({ get: jest.fn() }));
jest.mock("../src/services/txMetadata.service", () => ({ fetchTxMetadataByHash: jest.fn() }));
jest.mock("../src/services/ingestion/proposalPipeline", () => ({
  runProposalDownstreamPipeline: jest.fn(async () => ({
    votes: { success: true, stats: {} }, votingPower: { success: true },
  })),
}));

const remote = axios.get as jest.Mock;
const survey = fetchTxMetadataByHash as jest.Mock;
const raw = { body: { title: "Title", abstract: "Summary", rationale: "Reasons" } };
const active = {
  status: "ACTIVE", title: "Good", description: "Existing", rationale: "Keep",
  metadata: null, linkedSurveyTxId: "a".repeat(64), surveyDetails: "{}",
};
const digest = (json: string) => blake2bHex(Buffer.from(json), undefined, 32);
const gateway = "https://test.myfilebase.com";
const previousEnv = process.env;
const cid = "QmetgjDsDK7JkkQxvBPgLJFsTCCzGKp1rg7ZV2JhAALfzi";
let seq = 0;
function reply(json: string) {
  remote.mockResolvedValue({ status: 200, data: Buffer.from(json), headers: {} });
}

async function sync(existing: unknown, meta_json?: object, hash: string | null = digest(JSON.stringify(raw))) {
  const proposal = {
    findUnique: jest.fn().mockResolvedValue(existing),
    upsert: jest.fn().mockResolvedValue({ id: 1, proposalId: "gov1", status: "ACTIVE" }),
  };
  const result = await ingestProposalData({
    proposal_id: "gov1", proposal_tx_hash: "tx1", proposal_index: 0,
    proposal_type: "InfoAction", proposed_epoch: 490, expiration: 510,
    meta_url: "ipfs://" + cid + "/" + seq, meta_hash: hash, meta_json,
  }, { currentEpoch: 500, db: { proposal } as any });
  expect(result.success).toBe(true);
  expect(proposal.findUnique).toHaveBeenCalledTimes(1);
  expect(proposal.upsert).toHaveBeenCalledTimes(1);
  return proposal.upsert.mock.calls[0][0];
}

beforeEach(() => {
  seq++;
  process.env = { ...previousEnv, IPFS_PRIMARY_GATEWAY: gateway, IPFS_FALLBACK_GATEWAY: "" };
  remote.mockReset();
  survey.mockReset();
});
afterEach(() => { process.env = previousEnv; });

it.each([null, "<html>Just a moment...</html>", { body: {} }, { error: "denied" }])(
  "continues status and vote sync without erasing existing fields for %j", async response => {
    reply(typeof response === "string" ? response : JSON.stringify(response));
    const { update } = await sync({ ...active, metadata: '{"body":{"title":"Good"}}' });
    expect(update.status).toBe("ACTIVE");
    for (const key of ["title", "description", "rationale", "metadata", "linkedSurveyTxId", "surveyDetails"]) {
      expect(update).not.toHaveProperty(key);
    }
  }
);

it("fills missing text from saved metadata without HTTP or overwriting good fields", async () => {
  const { update } = await sync({ ...active, title: "Untitled Proposal", description: "Summary",
    rationale: "Reasons", metadata: JSON.stringify(raw) });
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
  reply(JSON.stringify(raw));
  const { update } = await sync({ ...active, title: "Untitled Proposal", linkedSurveyTxId: null }, { body: {} });
  expect(remote).toHaveBeenCalledTimes(1);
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
  reply(JSON.stringify(link));
  survey.mockRejectedValue(new Error("Koios unavailable"));
  const { create, update } = await sync(null, undefined, digest(JSON.stringify(link)));
  expect(create.linkedSurveyTxId).toBe(link.surveyTxId);
  expect(update).not.toHaveProperty("surveyDetails");
  expect(survey).toHaveBeenCalledTimes(1);
});

it("repairs a complete but incorrect document on conflict and reuses the original bytes next sync", async () => {
  const original = JSON.stringify(raw, null, 2) + "\n";
  const hash = digest(original);
  const wrong = { ...active, linkedSurveyTxId: null, metadata: JSON.stringify({
    body: { title: active.title, abstract: active.description, rationale: active.rationale },
  }) };
  reply(original);
  const { update } = await sync(wrong, raw, hash);
  expect(update).toMatchObject({
    title: "Title", description: "Summary", rationale: "Reasons", metadata: original,
  });
  expect(remote).toHaveBeenCalledTimes(1);
  const next = await sync({ ...wrong, ...update }, raw, hash);
  for (const key of ["title", "description", "rationale", "metadata"]) {
    expect(next.update).not.toHaveProperty(key);
  }
  expect(remote).toHaveBeenCalledTimes(1);
});

it("repairs only the incorrect column from a verified cached document without HTTP", async () => {
  const { update } = await sync({ ...active, metadata: JSON.stringify(raw),
    description: "Summary", rationale: "Reasons", linkedSurveyTxId: null });
  expect(update.title).toBe("Title");
  expect(update).not.toHaveProperty("description");
  expect(update).not.toHaveProperty("metadata");
  expect(remote).not.toHaveBeenCalled();
});

it("preserves populated fields on both unverified conflicts and failed hash checks", async () => {
  reply(JSON.stringify(raw));
  for (const hash of [null, "a".repeat(64)]) {
    const { update } = await sync({ ...active, linkedSurveyTxId: null }, raw, hash);
    for (const key of ["title", "description", "rationale", "metadata"]) {
      expect(update).not.toHaveProperty(key);
    }
  }
  expect(remote).toHaveBeenCalledTimes(1);
});
