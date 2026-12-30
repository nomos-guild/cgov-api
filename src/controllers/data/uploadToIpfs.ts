import { Request, Response } from "express";
import { requireCid } from "../../utils/ipfs";

/**
 * POST /data/ipfs/upload
 *
 * Accepts a JSON object in the request body and uploads it to IPFS
 * via Pinata's public network. Returns the CID and a public gateway URL.
 *
 * Request body: { json: object }
 * Response: { success: true, cid: string, url: string }
 */
export const postUploadToIpfs = async (req: Request, res: Response) => {
  try {
    const json = req.body?.json;

    if (!json || typeof json !== "object" || Array.isArray(json)) {
      return res.status(400).json({
        error: "Missing or invalid 'json' field in request body",
      });
    }

    const jwt = process.env.PINATA_JWT?.trim();

    if (!jwt) {
      return res.status(500).json({
        error: "IPFS upload not configured",
      });
    }

    // Mesh hashDrepAnchor hashes this exact UTF-8 representation, without a trailing LF.
    const blob = new Blob([JSON.stringify(json, null, 2)], {
      type: "application/json",
    });
    const formData = new FormData();
    formData.append("network", "public");
    formData.append("file", blob, "metadata.jsonld");

    const response = await fetch("https://uploads.pinata.cloud/v3/files", {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${jwt}` },
      body: formData,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Pinata upload failed (${response.status})`);
    }
    const result = await response.json() as { data?: { cid?: string } };
    const cid = requireCid(result.data?.cid);

    console.log(`[IPFS Upload] ✓ Uploaded and pinned to IPFS: ${cid}`);

    res.json({
      success: true,
      cid,
      url: `https://ipfs.io/ipfs/${cid}`,
    });
  } catch (error) {
    console.error("[IPFS Upload] Error:", error instanceof Error ? error.message : "Unknown error");
    res.status(500).json({
      error: "Failed to upload to IPFS",
      message: "Could not confirm public IPFS upload",
    });
  }
};
