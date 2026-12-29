import { Request, Response } from "express";
import { koiosGet, koiosGetAll } from "../../services/koios";
import { extractTreasuryWithdrawalAmount } from "../../services/ingestion/proposalStatus.policy";
import type { KoiosProposal } from "../../types/koios.types";
import { formatAxiosLikeError } from "../../utils/format-http-client-error";

function toProposalResponse(row: KoiosProposal) {
  return {
    id: row.proposal_id,
    tx_hash: row.proposal_tx_hash,
    cert_index: row.proposal_index,
    governance_type: row.proposal_type.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase(),
    withdrawalAmount: extractTreasuryWithdrawalAmount(row)?.toString() ?? null,
  };
}

export const getProposals = async (req: Request, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(parseInt(String(req.query.count), 10) || 100, 100));
    const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
    const order = req.query.order === "desc" ? "desc" : "asc";
    const params = {
      select: "proposal_id,proposal_tx_hash,proposal_index,proposal_type,withdrawal,proposal_description,block_time",
      // Multiple actions can share both a block and a transaction.
      order: `block_time.${order},proposal_tx_hash.${order},proposal_index.${order}`,
    };
    const context = { source: "data.proposals" };
    const rows = req.query.page
      ? await koiosGet<KoiosProposal[]>("/proposal_list", {
          ...params, limit, offset: (page - 1) * limit,
        }, context)
      : await koiosGetAll<KoiosProposal>("/proposal_list", params, context);
    res.json(rows.map(toProposalResponse));
  } catch (error) {
    console.error("Error fetching proposals:", formatAxiosLikeError(error));
    res.status(500).json({
      error: "Failed to fetch governance proposals",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
};
