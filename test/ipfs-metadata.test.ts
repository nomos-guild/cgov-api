import axios from "axios";
import { blake2bHex } from "blakejs";
import { fetchJsonWithBrowserLikeClient as read } from "../src/services/remoteMetadata.service";
import { ipfsPath } from "../src/services/ipfsMetadata.service";

jest.mock("axios", () => ({ get: jest.fn() }));
const get = axios.get as jest.Mock;
const cid = "QmetgjDsDK7JkkQxvBPgLJFsTCCzGKp1rg7ZV2JhAALfzi";
const anchor = "ipfs://" + cid;
const proposal = { body: { title: "Title", abstract: "Summary", rationale: "Reasons" } };
const bytes = Buffer.from(JSON.stringify(proposal, null, 2));
const ok = { status: 200, headers: {}, data: bytes };
const original = process.env;
let primary: string;
let fallback: string;
let seq = 0;

beforeEach(() => {
  get.mockReset();
  seq++;
  primary = "https://gateway" + seq + ".myfilebase.com";
  fallback = "https://backup" + seq + ".mypinata.cloud";
  process.env = {
    ...original, IPFS_PRIMARY_GATEWAY: primary + "/", IPFS_FALLBACK_GATEWAY: fallback + "/ipfs/",
    FILEBASE_GATEWAY_TOKEN: "filebase-only", PINATA_GATEWAY_KEY: "read-only", PINATA_JWT: "upload-only",
  };
});
afterEach(() => {
  process.env = original;
  jest.restoreAllMocks();
});

it("normalises CIDv0 paths without changing case or copying query secrets", () => {
  expect(ipfsPath(anchor + "/my file?key=secret")).toBe(cid + "/my%20file");
  expect(ipfsPath("ipfs://ipfs/" + cid)).toBe(cid);
  expect(ipfsPath("https://ipfs.io/ipfs/" + cid + "#x")).toBe(cid);
  expect(ipfsPath("https://example.com/anchor")).toBeNull();
  expect(() => ipfsPath(anchor + "/%2e%2e/path")).toThrow();
  expect(() => ipfsPath("ipfs://invalid")).toThrow();
});

it("deduplicates simultaneous reads and checks the original bytes", async () => {
  const hash = blake2bHex(bytes, undefined, 32);
  get.mockResolvedValue(ok);
  const results = await Promise.all([read(anchor, "proposal", hash),
    read("https://ipfs.io/ipfs/" + cid, "proposal", hash)]);
  expect(results).toEqual([proposal, proposal]);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get.mock.calls[0][0]).toBe(primary + "/ipfs/" + cid);
  expect(get.mock.calls[0][1].headers).toEqual({
    Accept: expect.any(String), "x-filebase-gateway-token": "filebase-only",
  });
});

it.each([
  [403, "challenge"], [404, "CONTENT_NOT_HOSTED"], [429, "limited"],
  [200, "<html>Just a moment...</html>"], [200, '{"body":{}}'], [503, "down"],
])("falls back for %i %s and scopes the Pinata key", async (status, body) => {
  get.mockResolvedValueOnce({ status, headers: {}, data: Buffer.from(body) }).mockResolvedValueOnce(ok);
  expect(await read(anchor, "proposal")).toEqual(proposal);
  expect(get).toHaveBeenCalledTimes(2);
  expect(get.mock.calls[1][0]).toBe(fallback + "/ipfs/" + cid);
  expect(get.mock.calls[1][1]).toMatchObject({
    maxRedirects: 0, headers: { "x-pinata-gateway-token": "read-only" },
  });
  expect(JSON.stringify(get.mock.calls[0])).not.toContain("read-only");
  expect(JSON.stringify(get.mock.calls[1])).not.toContain("filebase-only");
  expect(JSON.stringify(get.mock.calls)).not.toContain("upload-only");
});

it("discards a well-formed document with the wrong hash", async () => {
  get.mockResolvedValueOnce({ ...ok, data: Buffer.from(JSON.stringify(proposal)) }).mockResolvedValueOnce(ok);
  expect(await read(anchor, "proposal", blake2bHex(bytes, undefined, 32))).toEqual(proposal);
  expect(get).toHaveBeenCalledTimes(2);
});

it("checks the original bytes of ordinary HTTPS anchors and ignores self-reported verification", async () => {
  const hash = blake2bHex(bytes, undefined, 32);
  get.mockResolvedValueOnce({
    ...ok, data: Buffer.from(JSON.stringify({ verified: true, body: { title: "Wrong" } })),
  }).mockResolvedValueOnce(ok);
  const url = "https://example.com/proposal.json";
  expect(await read(url, "proposal", hash)).toBeNull();
  expect(await read(url, "proposal", hash)).toEqual(proposal);
  expect(get.mock.calls[0][1].responseType).toBe("arraybuffer");
});

it("prefers a complete fallback document to partial JSON with no anchor hash", async () => {
  get.mockResolvedValueOnce({ ...ok, data: Buffer.from('{"body":{"title":"Incomplete"}}') })
    .mockResolvedValueOnce(ok);
  expect(await read(anchor, "proposal")).toEqual(proposal);
  expect(get).toHaveBeenCalledTimes(2);
});

it("limits concurrent gateway reads across distinct vote anchors", async () => {
  process.env.IPFS_MAX_CONCURRENCY = "2";
  let active = 0;
  let peak = 0;
  get.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return { ...ok, data: Buffer.from('{"body":{"comment":"OK"}}') };
  });
  const votes = await Promise.all(Array.from({ length: 6 }, (_, i) => read(anchor + "/" + i, "vote")));
  expect(votes.every(v => v?.body.comment === "OK")).toBe(true);
  expect(peak).toBe(2);
});

it("respects provider cooldowns, suppresses repeated misses and recovers", async () => {
  const now = jest.spyOn(Date, "now").mockReturnValue(100_000);
  get.mockResolvedValueOnce({ status: 429, headers: { "retry-after": "120" } })
    .mockRejectedValueOnce(new Error("timeout")).mockResolvedValue(ok);
  expect(await read(anchor + "/retry", "proposal")).toBeNull();
  expect(await read(anchor + "/retry", "proposal")).toBeNull();
  expect(get).toHaveBeenCalledTimes(2);
  now.mockReturnValue(135_000);
  expect(await read(anchor + "/retry", "proposal")).toEqual(proposal);
  expect(get.mock.calls[2][0]).toContain(fallback);
  now.mockReturnValue(221_000);
  expect(await read(anchor + "/new", "proposal")).toEqual(proposal);
  expect(get.mock.calls[3][0]).toContain(primary);
});

it("does not contact a public default gateway or a non-HTTPS origin", async () => {
  process.env.IPFS_PRIMARY_GATEWAY = "http://insecure.example/";
  delete process.env.IPFS_FALLBACK_GATEWAY;
  expect(await read(anchor + "/unconfigured", "proposal")).toBeNull();
  expect(get).not.toHaveBeenCalled();
});
