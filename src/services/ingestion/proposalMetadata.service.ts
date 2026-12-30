import { fetchTxMetadataByHash } from "../txMetadata.service";
import { fetchJsonWithBrowserLikeClient } from "../remoteMetadata.service";
import { isMetadata, isSurveyAnchor } from "../ipfsMetadata.service";
import {
  extractSurveyDetails,
  type SurveyDetails,
} from "../../libs/surveyMetadata";
import type { KoiosProposal } from "../../types/koios.types";

const UNTITLED = "Untitled Proposal";

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() && !value.includes("\0") ? value : null;
}

export function meaningfulTitle(value: string): boolean {
  return !!text(value) && value.trim() !== UNTITLED;
}

function fields(raw: unknown) {
  if (!isMetadata(raw, "proposal")) return null;
  const { body } = raw as { body?: Record<string, unknown> };
  const info = {
    title: text(body?.title) ?? UNTITLED,
    description: text(body?.abstract),
    rationale: text(body?.rationale),
    metadata: JSON.stringify(raw),
  };
  return { ...info, complete: isSurveyAnchor(raw) || !hasMissingProposalInfoFields(info) };
}

export function readStoredProposalMetadata(raw?: string | null) {
  if (!raw) return null;
  try {
    return fields(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function extractProposalMetadata(
  proposal: KoiosProposal,
  stored?: ReturnType<typeof readStoredProposalMetadata>
) {
  // A governance action ID identifies one immutable transaction and index.
  // Reuse a complete document even when Koios temporarily omits meta_json.
  if (stored?.complete) return stored;
  const inline = fields(proposal.meta_json);
  if (inline?.complete) return inline;

  if (proposal.meta_url) {
    try {
      const remote = fields(await fetchJsonWithBrowserLikeClient(
        proposal.meta_url, "proposal", proposal.meta_hash
      ));
      if (remote) {
        if (remote.complete || !inline) return remote;
        // Keep the downloaded document intact and fill display columns only.
        return {
          ...remote,
          title: meaningfulTitle(remote.title) ? remote.title : inline.title,
          description: remote.description ?? inline.description,
          rationale: remote.rationale ?? inline.rationale,
        };
      }
    } catch {
      // Gateway retries are deferred. An unavailable anchor must not abort vote sync.
    }
    console.warn("[Metadata] Proposal metadata unavailable", proposal.proposal_id);
  }
  return inline ?? stored ?? {
    title: UNTITLED, description: null, rationale: null, metadata: null, complete: false,
  };
}

export async function fetchLinkedSurveyDetails(
  surveyTxId: string
): Promise<SurveyDetails | null> {
  const metadata = await fetchTxMetadataByHash(surveyTxId);
  if (!metadata) {
    return null;
  }

  return extractSurveyDetails(metadata);
}

function hasMissingProposalInfoFields(fields: {
  title: string;
  description: string | null;
  rationale: string | null;
}): boolean {
  return (
    !meaningfulTitle(fields.title) ||
    !text(fields.description) ||
    !text(fields.rationale)
  );
}
