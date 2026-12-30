import { CID } from "multiformats/cid";

// Only accept a bare, canonical CID for the public gateway URL.
export function requireCid(value: unknown): string {
  if (typeof value === "string" && /^[A-Za-z0-9]+$/.test(value)) {
    try {
      if (CID.parse(value).toString() === value) return value;
    } catch {
      // Do not include provider responses in errors.
    }
  }
  throw new Error("Invalid IPFS CID");
}
