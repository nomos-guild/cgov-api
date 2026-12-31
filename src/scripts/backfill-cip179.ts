// Historical proposals are skipped by normal sync. Repair only their anchor
// fields and verified survey references, never votes, status or proposal text.
import "dotenv/config";
import { parseCip179Link } from "../libs/cip179Link";
import { fetchVerifiedAnchor } from "../services/cip179/anchor.service";
import { cip179Network } from "../services/cip179/network";
import { koiosGetAll } from "../services/koios";
import { prisma } from "../services/prisma";
import type { KoiosProposal } from "../types/koios.types";
import { formatAxiosLikeError } from "../utils/format-http-client-error";

async function run() {
  const apply = process.argv.includes("--apply");
  const network = cip179Network().name;
  const proposals = await prisma.proposal.findMany({
    select: {
      proposalId: true, txHash: true, certIndex: true, metadata: true,
      metaUrl: true, metaHash: true, linkedSurveyTxId: true, linkedSurveyIndex: true,
    },
  });
  const chain = await koiosGetAll<KoiosProposal>("/proposal_list", {
    select: "proposal_id,proposal_tx_hash,proposal_index,meta_url,meta_hash,meta_json",
    order: "proposal_id.asc",
  }, { source: "cip179.backfill" });
  const byId = new Map(chain.map(row => [row.proposal_id, row]));
  let linked = 0, changed = 0, unresolved = 0;
  for (const proposal of proposals) {
    const row = byId.get(proposal.proposalId);
    if (!row || row.proposal_tx_hash !== proposal.txHash ||
        String(row.proposal_index) !== proposal.certIndex || !row.meta_url ||
        !row.meta_hash || !/^[a-f0-9]{64}$/i.test(row.meta_hash)) {
      unresolved++;
      continue;
    }
    const data: { metaUrl: string; metaHash: string; linkedSurveyTxId?: string; linkedSurveyIndex?: number } =
      { metaUrl: row.meta_url, metaHash: row.meta_hash };
    if (parseCip179Link(proposal.metadata).linked || parseCip179Link(row.meta_json).linked ||
        proposal.linkedSurveyTxId) {
      try {
        const verified = await fetchVerifiedAnchor(row.meta_url, row.meta_hash);
        const ref = parseCip179Link(verified).surveyRef;
        if (!ref) throw new Error("Invalid link");
        data.linkedSurveyTxId = ref.txId;
        data.linkedSurveyIndex = ref.index;
        linked++;
      } catch {
        console.warn("Unresolved survey anchor", proposal.proposalId);
        unresolved++;
      }
    }
    if (proposal.metaUrl === data.metaUrl && proposal.metaHash === data.metaHash &&
        (!data.linkedSurveyTxId || (proposal.linkedSurveyTxId === data.linkedSurveyTxId &&
          proposal.linkedSurveyIndex === data.linkedSurveyIndex))) continue;
    changed++;
    if (apply) await prisma.proposal.update({ where: { proposalId: proposal.proposalId }, data });
  }
  console.log({ network, apply, total: proposals.length, changed, linked, unresolved });
  if (unresolved) process.exitCode = 2;
}

run().catch(error => {
  console.error("CIP-179 backfill failed", formatAxiosLikeError(error));
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
