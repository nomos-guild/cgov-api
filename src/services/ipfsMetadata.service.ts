import axios from "axios";
import { blake2bHex } from "blakejs";
import { requireCid } from "../utils/ipfs";
import { ConcurrencyLimiter } from "./koios/limiters";
import { getBoundedIntEnv } from "./koios/shared";

export type MetadataKind = "proposal" | "vote" | "pool";
type JsonObject = Record<string, unknown>;
export type MetadataDocument = { data: JsonObject; json: string; verified: boolean };

function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !value.includes("\0");
}

export function isSurveyAnchor(value: unknown): boolean {
  return isObject(value) && value.kind === "cardano-governance-survey-link" &&
    typeof value.surveyTxId === "string" && /^[a-f0-9]{64}$/i.test(value.surveyTxId);
}

export function isMetadata(value: unknown, kind: MetadataKind): boolean {
  if (!isObject(value) || value.error || value.errors) return false;
  if (kind === "pool") return Object.keys(value).length > 0;
  if (kind === "proposal" && isSurveyAnchor(value)) return true;
  if (kind === "vote" && (nonblank(value.comment) || nonblank(value.rationale))) return true;
  const body = value.body;
  if (!isObject(body) || body.error || body.errors) return false;
  if (kind === "vote") return [body.comment, body.rationale, body.summary, body.conclusion,
    body.constitutionality, body.precedent, body.counterargument].some(v =>
    nonblank(v) || (isObject(v) && nonblank(v["@value"])) ||
    (Array.isArray(v) && v.some(nonblank))
  );
  return (nonblank(body.title) && body.title.trim() !== "Untitled Proposal") ||
    nonblank(body.abstract) || nonblank(body.rationale);
}

function matchesAnchor(json: string, hash?: string | null): boolean {
  return typeof hash === "string" && /^[a-f0-9]{64}$/i.test(hash) &&
    blake2bHex(Buffer.from(json, "utf8"), undefined, 32) === hash.toLowerCase();
}

// Exact matches prove the content. A mismatch after parsing proves nothing
// because Koios or older database rows may have reformatted the JSON.
export function metadataDocument(
  data: unknown, kind: MetadataKind, hash?: string | null, original?: string
): MetadataDocument | null {
  if (!isObject(data) || !isMetadata(data, kind)) return null;
  try {
    const json = original ?? JSON.stringify(data);
    return { data, json, verified: matchesAnchor(json, hash) };
  } catch {
    return null;
  }
}

// Verify the exact response, including whitespace. Never trust a "verified"
// flag from the payload or reconstruct the bytes of a downloaded document.
export function parseMetadataBytes(
  bytes: Buffer, kind: MetadataKind, hash?: string | null
): MetadataDocument | null {
  const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const doc = metadataDocument(JSON.parse(json), kind, hash, json);
  return hash && !doc?.verified ? null : doc;
}

// Keep the original URL on chain and in PostgreSQL. Only rewrite the read.
export function ipfsPath(raw: string): string | null {
  const url = raw.trim();
  const match = /^(?:ipfs:\/\/(?:ipfs\/)?|(?:https?:\/\/)?(?:ipfs\.io|dweb\.link|gateway\.pinata\.cloud|[^/]+\.mypinata\.cloud|[^/]+\.myfilebase\.com)\/ipfs\/)([^?#]*)/i.exec(url);
  if (!match) return null;
  const [cid, ...parts] = match[1].split("/");
  requireCid(cid);
  return [cid, ...parts.map(segment => {
    const part = decodeURIComponent(segment);
    if (part === "." || part === ".." || /[/\\\x00-\x1f]/.test(part)) {
      throw new Error("Invalid IPFS path");
    }
    return encodeURIComponent(part);
  })].join("/");
}

type Gateway = { origin: string; headers: Record<string, string> };
function configuredGateways(): Gateway[] {
  const gateways: Gateway[] = [];
  for (const name of ["IPFS_PRIMARY_GATEWAY", "IPFS_FALLBACK_GATEWAY"]) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    try {
      const url = new URL(raw);
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
          url.username || url.password || url.search || url.hash ||
          !/^\/(?:ipfs\/?)?$/.test(url.pathname)) throw new Error();
      if (gateways.some(g => g.origin === url.origin)) continue;
      // Credentials only travel to the configured origin for their provider.
      const headers: Record<string, string> = {};
      const filebase = process.env.FILEBASE_GATEWAY_TOKEN?.trim();
      const pinata = process.env.PINATA_GATEWAY_KEY?.trim();
      if (url.hostname.endsWith(".myfilebase.com") && filebase) {
        headers["x-filebase-gateway-token"] = filebase;
      }
      if (url.hostname.endsWith(".mypinata.cloud") && pinata) {
        headers["x-pinata-gateway-token"] = pinata;
      }
      gateways.push({ origin: url.origin, headers });
    } catch {
      console.warn("[IPFS] Ignoring invalid gateway setting", name);
    }
  }
  return gateways;
}

const limiter = new ConcurrencyLimiter("IPFS", () =>
  getBoundedIntEnv("IPFS_MAX_CONCURRENCY", 3, 1, 16)
);
const inFlight = new Map<string, Promise<MetadataDocument | null>>();
const cooldown = new Map<string, number>();
const failures = new Map<string, { attempts: number; next: number }>();
let warnedMissingGateways = false;

function retryDelay(value: unknown): number {
  const delay = typeof value !== "string" ? NaN :
    /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? delay : 60_000;
}

async function retrieve(path: string, kind: MetadataKind, hash?: string | null) {
  const gateways = configuredGateways();
  let partial: MetadataDocument | null = null;
  if (!gateways.length && !warnedMissingGateways) {
    console.warn("[IPFS] No read gateway configured. Set IPFS_PRIMARY_GATEWAY.");
    warnedMissingGateways = true;
  }
  for (const { origin, headers } of gateways) {
    if ((cooldown.get(origin) ?? 0) > Date.now()) continue;
    let reason = "network or timeout";
    try {
      const res = await axios.get<Buffer>(origin + "/ipfs/" + path, {
        responseType: "arraybuffer",
        timeout: getBoundedIntEnv("IPFS_TIMEOUT_MS", 10000, 1000, 60000),
        maxContentLength: 2 * 1024 * 1024,
        maxRedirects: 0,
        validateStatus: () => true,
        headers: { Accept: "application/json, application/ld+json, */*;q=0.5", ...headers },
      });
      const challenged = res.headers["cf-mitigated"] === "challenge";
      reason = challenged ? "challenge" : "HTTP " + res.status;
      if (res.status === 404 && res.data.toString("utf8").trim() === "CONTENT_NOT_HOSTED") {
        reason = "HTTP 404 CONTENT_NOT_HOSTED";
      }
      if (challenged || [401, 403, 429, 503].includes(res.status)) {
        cooldown.set(origin, Date.now() + retryDelay(res.headers["retry-after"]));
      }
      if (!challenged && res.status === 200) {
        reason = "invalid metadata";
        const doc = parseMetadataBytes(res.data, kind, hash);
        if (doc) {
          const { data } = doc;
          if (!hash && kind === "proposal" && !isSurveyAnchor(data) && isObject(data.body) &&
              (!nonblank(data.body.title) || data.body.title.trim() === "Untitled Proposal" ||
               !nonblank(data.body.abstract) || !nonblank(data.body.rationale))) {
            partial ??= doc;
            continue;
          }
          return doc;
        }
        if (hash) reason = "invalid metadata or anchor hash mismatch";
      }
    } catch {
      // Axios errors include request headers. Never log them or signed URLs.
    }
    console.warn("[IPFS] Gateway failed", new URL(origin).hostname, reason);
  }
  return partial;
}

// Share simultaneous requests and defer failures across syncs. A failed CID
// never becomes a permanent cache hit. Successful reads persist on the rows.
export async function fetchIpfsMetadata(path: string, kind: MetadataKind, hash?: string | null) {
  const key = JSON.stringify([path, kind, hash]);
  const previous = failures.get(key);
  if (previous && previous.next > Date.now()) return null;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const request = limiter.run(() => retrieve(path, kind, hash));
  inFlight.set(key, request);
  try {
    const result = await request;
    if (result) {
      failures.delete(key);
    } else {
      const attempts = Math.min((previous?.attempts ?? 0) + 1, 7);
      if (failures.size >= 4096) failures.delete(failures.keys().next().value!);
      failures.set(key, { attempts, next: Date.now() + 30_000 * 2 ** (attempts - 1) });
    }
    return result;
  } finally {
    inFlight.delete(key);
  }
}
