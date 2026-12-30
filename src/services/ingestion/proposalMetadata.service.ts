import { fetchTxMetadataByHash } from "../txMetadata.service";
import { fetchMetadataDocument } from "../remoteMetadata.service";
import { isSurveyAnchor, metadataDocument, type MetadataDocument } from "../ipfsMetadata.service";
import { extractSurveyDetails, type SurveyDetails } from "../../libs/surveyMetadata";
import type { KoiosProposal } from "../../types/koios.types";

const UNTITLED = "Untitled Proposal";
type ProposalText = { title: string; description: string | null; rationale: string | null };
type StoredProposal = ProposalText & { metadata: string | null };

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() && !value.includes("\0") ? value : null;
}

function meaningfulTitle(value: string): boolean {
  return !!text(value) && value.trim() !== UNTITLED;
}

function fields(doc: MetadataDocument | null) {
  if (!doc) return null;
  const body = doc.data.body as Record<string, unknown> | undefined;
  const info = {
    title: text(body?.title) ?? UNTITLED,
    description: text(body?.abstract),
    rationale: text(body?.rationale),
    metadata: doc.json,
    verified: doc.verified,
  };
  return { ...info, complete: isSurveyAnchor(doc.data) || !hasMissingProposalInfoFields(info) };
}

function readStored(raw?: string | null, hash?: string | null) {
  if (!raw) return null;
  try {
    return fields(metadataDocument(JSON.parse(raw), "proposal", hash, raw));
  } catch {
    return null;
  }
}

function conflicts(a?: ProposalText | null, b?: ProposalText | null) {
  if (!a || !b) return false;
  return (meaningfulTitle(a.title) && meaningfulTitle(b.title) && a.title !== b.title) ||
    (!!text(a.description) && !!text(b.description) && a.description !== b.description) ||
    (!!text(a.rationale) && !!text(b.rationale) && a.rationale !== b.rationale);
}

export async function extractProposalMetadata(
  proposal: KoiosProposal, existing?: StoredProposal | null
) {
  const hash = proposal.meta_hash;
  const stored = readStored(existing?.metadata, hash);
  if (stored?.verified) return stored;

  const inline = fields(metadataDocument(proposal.meta_json, "proposal", hash));
  if (inline?.verified) return inline;

  // A difference is a reason to check the original bytes, never sufficient
  // evidence to replace nonempty columns. Consistent cached rows need no HTTP.
  const conflict = conflicts(existing, stored) || conflicts(existing, inline) || conflicts(stored, inline);
  if (!conflict && stored?.complete) return stored;
  if (!conflict && inline?.complete) return inline;

  if (proposal.meta_url && (!conflict || hash)) {
    try {
      const remote = fields(await fetchMetadataDocument(proposal.meta_url, "proposal", hash));
      if (remote?.verified) return remote;
      if (remote && !conflict && !conflicts(existing, remote) && !conflicts(stored, remote) &&
          !conflicts(inline, remote)) {
        if (remote.complete || !inline) return remote;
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
    console.warn("[Metadata] Proposal metadata unavailable or inconsistent", proposal.proposal_id);
  }
  if (conflict) console.warn("[Metadata] Unverified proposal conflict preserved", proposal.proposal_id);
  return (!conflict && (inline ?? stored)) || {
    title: UNTITLED, description: null, rationale: null, metadata: null, complete: false, verified: false,
  };
}

// Reuse the original upsert. Unverified metadata may only fill gaps.
export function proposalTextUpdates(
  existing: StoredProposal | null, info: Awaited<ReturnType<typeof extractProposalMetadata>>
) {
  const { title, description, rationale, verified } = info;
  return {
    ...(meaningfulTitle(title) && title !== existing?.title &&
      (verified || !meaningfulTitle(existing?.title ?? "")) && { title }),
    ...(description && description !== existing?.description &&
      (verified || !text(existing?.description)) && { description }),
    ...(rationale && rationale !== existing?.rationale &&
      (verified || !text(existing?.rationale)) && { rationale }),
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
