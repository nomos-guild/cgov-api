import express from "express";
import request from "supertest";
import { blake2bHex } from "blakejs";
import { postUploadToIpfs } from "../src/controllers/data/uploadToIpfs";

const path = "/data/ipfs/upload";
const app = express().use(express.json()).post(path, postUploadToIpfs);
const cid = "bafkreih5aznjvttude6c3wbvqeebb6rlx5wkbzyppv7garjiubll2ceym4";
const original = process.env.PINATA_JWT;
let http: jest.SpiedFunction<typeof fetch>;

beforeEach(() => {
  process.env.PINATA_JWT = "test-only";
  http = jest.spyOn(global, "fetch").mockRejectedValue(new Error("Unexpected request"));
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  if (original === undefined) delete process.env.PINATA_JWT;
  else process.env.PINATA_JWT = original;
  jest.restoreAllMocks();
});

// Reference hashes from the frontend's installed Mesh hashDrepAnchor.
it.each([
  [{ body: { comment: "Café" } }, "aeded46ece65b0d3065a7a39e26d6b2bdf0d6466ae831cb73ceda0c1d46a44e5"],
  [{ body: { title: "Test", comment: "Yes" }, authors: [] }, "b5ef3592c24e5049761f69dd30854b1cd6d360ca4c27b0f3dd87ed476ab49c4d"],
])("pins the exact anchor bytes for %j in one public upload", async (json, hash) => {
  http.mockResolvedValueOnce(Response.json({ data: { cid } }));
  await request(app).post(path).send({ json }).expect(200, {
    success: true, cid, url: `https://ipfs.io/ipfs/${cid}`,
  });
  expect(http).toHaveBeenCalledTimes(1);
  const [url, options] = http.mock.calls[0];
  expect(url).toBe("https://uploads.pinata.cloud/v3/files");
  expect(options?.headers).toEqual({ Authorization: "Bearer test-only" });
  const form = options?.body as FormData;
  expect(form.get("network")).toBe("public");
  const file = form.get("file") as Blob;
  expect(blake2bHex(new Uint8Array(await file.arrayBuffer()), undefined, 32)).toBe(hash);
});

it("rejects invalid input and missing credentials before contacting Pinata", async () => {
  await request(app).post(path).send({}).expect(400);
  delete process.env.PINATA_JWT;
  await request(app).post(path).send({ json: {} }).expect(500);
  expect(http).not.toHaveBeenCalled();
});

it("does not accept missing or malformed CIDs or expose upstream errors", async () => {
  for (const response of [Response.json({}), Response.json({ data: { cid: "invalid" } }),
    new Response("private upstream error", { status: 403 })]) {
    http.mockResolvedValueOnce(response);
    const result = await request(app).post(path).send({ json: {} }).expect(500);
    expect(result.text).not.toContain("private upstream error");
  }
});
