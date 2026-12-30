import "dotenv/config";
import { fetchIpfsMetadata, ipfsPath } from "../services/ipfsMetadata.service";

// Reads one public CID without loading Prisma, Koios, API routes or schedules.
async function main() {
  const [kind = "proposal", cid = "bafkreifxhjes4rjkumpz3jj3mtc37jzuqr4fmdkvci6i3qy6bakp6w45jy", hash] =
    process.argv.slice(2);
  if (kind !== "proposal" && kind !== "vote") {
    throw new Error("Expected proposal or vote");
  }
  const path = ipfsPath("ipfs://" + cid);
  if (!path || (hash && !/^[a-f0-9]{64}$/i.test(hash))) {
    throw new Error("Invalid CID or anchor hash");
  }
  const start = Date.now();
  const metadata = await fetchIpfsMetadata(path, kind, hash);
  if (!metadata) throw new Error("No gateway returned usable " + kind + " metadata");
  console.log("[IPFS] Read", kind, "metadata in", Date.now() - start, "ms",
    hash ? "(anchor hash verified)" : "(no anchor hash supplied)");
}

main().catch(error => {
  console.error("[IPFS]", error.message);
  process.exitCode = 1;
});
