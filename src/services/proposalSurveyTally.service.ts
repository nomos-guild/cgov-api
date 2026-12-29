import type { VoterType } from "@prisma/client";
import { TxCBOR } from "@meshsdk/core-cst";
import { bech32 } from "bech32";
import { prisma } from "./prisma";
import { koiosGet, koiosPost } from "./koios";
import { getTxCborBatch, getTxInfoBatch } from "./governanceProvider";
import { processInParallel } from "./ingestion/parallel";
import { getKoiosCurrentEpoch } from "./ingestion/sync-utils";
import { normalizeDrepIdToCip129 } from "../utils/drep-id";
import type {
  ResponderRole,
  SurveyLinkedActionId,
  SurveyLinkedVoteEvidence,
  SurveyTallyVote,
  WeightingMode,
} from "../libs/surveyMetadata";

const DEFAULT_SURVEY_TALLY_KOIOS_CONCURRENCY = 5;
const MAX_SURVEY_TALLY_KOIOS_CONCURRENCY = 20;

function getSurveyTallyKoiosConcurrency(): number {
  const rawValue = process.env.SURVEY_TALLY_KOIOS_CONCURRENCY;
  if (!rawValue) {
    return DEFAULT_SURVEY_TALLY_KOIOS_CONCURRENCY;
  }

  const parsed = parseInt(rawValue, 10);
  if (
    Number.isInteger(parsed) &&
    parsed > 0 &&
    parsed <= MAX_SURVEY_TALLY_KOIOS_CONCURRENCY
  ) {
    return parsed;
  }

  return DEFAULT_SURVEY_TALLY_KOIOS_CONCURRENCY;
}

type VoteCoreEntry = {
  responderRole: ResponderRole;
  responseCredential: string;
  action: SurveyLinkedActionId;
};

export async function enrichSurveyTallyVotes(
  votes: SurveyTallyVote[],
  linkedActionId: SurveyLinkedActionId
): Promise<SurveyTallyVote[]> {
  if (votes.length === 0) {
    return [];
  }

  const hashes = [...new Set(votes.map(vote => vote.txHash).filter(Boolean))];
  const rows = await getTxInfoBatch(hashes, {
    includeGovernance: true,
    source: "proposal-survey-tally.tx-info",
  });
  const txInfoMap = new Map(rows.map(row => [row.tx_hash, row]));
  const entries = new Map<string, VoteCoreEntry[]>();
  for (const row of rows) {
    const parsed = extractVoteEntriesFromKoiosTxInfo(row.voting_procedures);
    if (parsed) entries.set(row.tx_hash, parsed);
  }

  const missing = hashes.filter(hash => !entries.has(hash));
  if (missing.length) {
    const fallback = await getTxCborBatch(missing, { source: "proposal-survey-tally.tx-cbor" });
    for (const row of fallback) {
      const parsed = row.cbor && extractVoteEntriesFromCbor(row.cbor);
      if (parsed && !entries.has(row.tx_hash)) entries.set(row.tx_hash, parsed);
    }
  }

  return votes.map(vote => {
    const txInfo = txInfoMap.get(vote.txHash);
    const linkedVoteEvidence = buildLinkedVoteEvidence(
      entries.get(vote.txHash) ?? null, linkedActionId, vote.voterType, vote.voterId
    );
    return {
      ...vote,
      absoluteSlot: txInfo?.absolute_slot ?? vote.absoluteSlot ?? null,
      txBlockIndex: txInfo?.tx_block_index ?? vote.txBlockIndex ?? null,
      metadataPosition: vote.metadataPosition ?? 0,
      responseCredential: linkedVoteEvidence.responseCredential ?? vote.responseCredential ?? null,
      linkedVoteEvidence,
    };
  });
}

export async function applyEndEpochWeights(
  votes: SurveyTallyVote[],
  roleWeighting: Partial<Record<ResponderRole, WeightingMode>>,
  endEpoch: number
): Promise<SurveyTallyVote[]> {
  if (votes.length === 0) {
    return [];
  }

  const currentEpoch = await getCurrentEpoch();
  const drepWeights = await loadDrepWeights(votes, roleWeighting, endEpoch);
  const spoWeights = await loadSpoWeights(votes, roleWeighting, endEpoch, currentEpoch);

  return votes.map((vote) => {
    const role = mapVoterTypeToResponderRole(vote.voterType);
    const weightingMode = roleWeighting[role];

    if (!weightingMode || weightingMode === "CredentialBased") {
      return vote;
    }

    if (role === "DRep") {
      const weight = drepWeights.get(vote.voterId);
      return {
        ...vote,
        snapshotWeight: weight?.weight ?? null,
        snapshotWeightError: weight?.error ?? null,
      };
    }

    if (role === "SPO") {
      const weight = spoWeights.get(vote.voterId);
      return {
        ...vote,
        snapshotWeight: weight?.weight ?? null,
        snapshotWeightError: weight?.error ?? null,
      };
    }

    return vote;
  });
}

export async function applyProvisionalWeights(
  votes: SurveyTallyVote[],
  roleWeighting: Partial<Record<ResponderRole, WeightingMode>>,
  currentEpoch: number
): Promise<SurveyTallyVote[]> {
  if (votes.length === 0) {
    return [];
  }

  const drepWeights = await loadDrepWeights(votes, roleWeighting, currentEpoch, {
    provisional: true,
  });
  const spoWeights = await loadSpoWeights(votes, roleWeighting, currentEpoch, currentEpoch, {
    provisional: true,
  });

  return votes.map((vote) => {
    const role = mapVoterTypeToResponderRole(vote.voterType);
    const weightingMode = roleWeighting[role];

    if (!weightingMode || weightingMode === "CredentialBased") {
      return vote;
    }

    if (role === "DRep") {
      const weight = drepWeights.get(vote.voterId);
      return {
        ...vote,
        snapshotWeight:
          weight?.weight ??
          (vote.votingPower ? Number(vote.votingPower) / 1_000_000 : null),
        snapshotWeightError: undefined,
      };
    }

    if (role === "SPO") {
      const weight = spoWeights.get(vote.voterId);
      return {
        ...vote,
        snapshotWeight:
          weight?.weight ??
          (vote.votingPower ? Number(vote.votingPower) / 1_000_000 : null),
        snapshotWeightError: undefined,
      };
    }

    return vote;
  });
}

export const getCurrentEpoch = getKoiosCurrentEpoch;

export function collectPendingFinalizationWarnings(
  votes: SurveyTallyVote[]
): string[] {
  const warnings = new Set<string>();

  for (const vote of votes) {
    for (const warning of vote.linkedVoteEvidence?.warnings ?? []) {
      warnings.add(warning);
    }
    if (vote.snapshotWeightError) {
      warnings.add(vote.snapshotWeightError);
    }
  }

  return Array.from(warnings);
}

function extractVoteEntriesFromCbor(cborHex: string): VoteCoreEntry[] | null {
  try {
    const procedures = TxCBOR.deserialize(TxCBOR(cborHex)).body.votingProcedures;
    if (!procedures?.length) return null;
    const entries: VoteCoreEntry[] = [];
    for (const { voter, votes } of procedures) {
      const hash = Buffer.from(voter.credential.hash, "hex");
      // CIP-129 credentials include a role and key/script header. Pool IDs do not.
      const type = voter.__typename;
      let responderRole: ResponderRole;
      let responseCredential: string;
      if (type === "dRepKeyHash" || type === "dRepScriptHash") {
        responderRole = "DRep";
        const header = type === "dRepKeyHash" ? 0x22 : 0x23;
        responseCredential = bech32.encode("drep", bech32.toWords([header, ...hash]));
      } else if (type === "ccHotKeyHash" || type === "ccHotScriptHash") {
        responderRole = "CC";
        const header = type === "ccHotKeyHash" ? 0x02 : 0x03;
        responseCredential = bech32.encode("cc_hot", bech32.toWords([header, ...hash]));
      } else if (type === "stakePoolKeyHash") {
        responderRole = "SPO";
        responseCredential = bech32.encode("pool", bech32.toWords(hash));
      } else {
        return null;
      }
      for (const { actionId } of votes) {
        entries.push({
          responderRole, responseCredential,
          action: { txId: actionId.id, govActionIx: actionId.actionIndex },
        });
      }
    }
    return entries.length ? entries : null;
  } catch {
    return null;
  }
}

function extractVoteEntriesFromKoiosTxInfo(
  rawVotingProcedures: unknown
): VoteCoreEntry[] | null {
  if (!Array.isArray(rawVotingProcedures) || rawVotingProcedures.length === 0) {
    return null;
  }

  const entries: VoteCoreEntry[] = [];
  for (const entry of rawVotingProcedures) {
    // Never silently drop an unparseable sibling: a multi-vote tx must not pass as one vote.
    if (!isObject(entry)) return null;
    const role = entry.voter_role === "ConstitutionalCommittee" ? "CC" : entry.voter_role;
    if ((role !== "DRep" && role !== "CC" && role !== "SPO") ||
        typeof entry.voter !== "string" || !entry.voter ||
        typeof entry.proposal_tx_hash !== "string" || !entry.proposal_tx_hash ||
        !Number.isSafeInteger(entry.proposal_index) || entry.proposal_index < 0) return null;
    entries.push({
      responderRole: role,
      responseCredential: role === "DRep" ? normalizeDrepIdToCip129(entry.voter) : entry.voter,
      action: { txId: entry.proposal_tx_hash, govActionIx: entry.proposal_index },
    });
  }
  return entries;
}

function buildLinkedVoteEvidence(
  voteEntries: VoteCoreEntry[] | null,
  linkedActionId: SurveyLinkedActionId,
  fallbackVoterType: VoterType,
  fallbackVoterId: string
): SurveyLinkedVoteEvidence {
  const fallbackRole = mapVoterTypeToResponderRole(fallbackVoterType);
  const fallbackCredential = fallbackRole === "DRep"
    ? normalizeDrepIdToCip129(fallbackVoterId) : fallbackVoterId;
  const errors: string[] = [];

  if (!voteEntries || voteEntries.length === 0) {
    return {
      valid: true,
      errors: [],
      warnings: [
        "Linked vote transaction body could not be inspected for voting_procedures; cgov-api fell back to Koios vote_list identity for this response.",
      ],
      responderRole: fallbackRole,
      responseCredential: fallbackCredential,
      linkedActionId: null,
    };
  }

  if (voteEntries.length !== 1) {
    errors.push(
      "Linked survey responses must contain exactly one voting_procedures voter entry."
    );
  }

  const { action, responderRole, responseCredential } = voteEntries[0];
  if (
    action.txId !== linkedActionId.txId ||
    action.govActionIx !== linkedActionId.govActionIx
  ) {
    errors.push(
      "Linked survey response voting_procedures govActionId does not match the referenced governance action."
    );
  }

  if (responderRole !== fallbackRole || responseCredential !== fallbackCredential) {
    errors.push(
      "Koios vote_list identity does not match the transaction voting_procedures voter."
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    responderRole,
    responseCredential,
    linkedActionId: action,
  };
}

async function loadDrepWeights(
  votes: SurveyTallyVote[],
  roleWeighting: Partial<Record<ResponderRole, WeightingMode>>,
  epochNo: number,
  options?: {
    provisional?: boolean;
  }
): Promise<Map<string, { weight: number; error?: string }>> {
  const drepIds = Array.from(
    new Set(
      votes
        .filter(
          (vote) =>
            mapVoterTypeToResponderRole(vote.voterType) === "DRep" &&
            roleWeighting.DRep === "StakeBased"
        )
        .map((vote) => vote.voterId)
    )
  );

  const result = new Map<string, { weight: number; error?: string }>();
  if (drepIds.length === 0) {
    return result;
  }

  const snapshots = await prisma.drepEpochSnapshot.findMany({
    where: {
      drepId: { in: drepIds },
      epoch: epochNo,
    },
    select: {
      drepId: true,
      votingPower: true,
    },
  });

  for (const snapshot of snapshots) {
    result.set(snapshot.drepId, {
      weight: Number(snapshot.votingPower) / 1_000_000,
    });
  }

  const missingIds = drepIds.filter((drepId) => !result.has(drepId));
  const drepLoadResult = await processInParallel(
    missingIds,
    (drepId) => drepId,
    async (drepId) => {
      const rows = await koiosGet<Array<{ amount?: string | null }>>(
        "/drep_voting_power_history",
        {
          _epoch_no: epochNo,
          _drep_id: drepId,
        },
        {
          source: "proposal-survey-tally.drep-weight.drep-voting-power",
        }
      );
      const amount = rows?.[0]?.amount;
      return {
        drepId,
        weight: amount ? Number(BigInt(amount)) / 1_000_000 : 0,
        error: amount
          ? undefined
          : options?.provisional
          ? undefined
          : `Missing endEpoch DRep voting power snapshot for ${drepId}.`,
      };
    },
    getSurveyTallyKoiosConcurrency()
  );
  for (const loaded of drepLoadResult.successful) {
    result.set(loaded.drepId, {
      weight: loaded.weight,
      error: loaded.error,
    });
  }
  for (const failed of drepLoadResult.failed) {
    result.set(failed.id, {
      weight: 0,
      error:
        options?.provisional
          ? undefined
          : failed.error ||
            `Failed to fetch endEpoch DRep voting power for ${failed.id}.`,
    });
  }

  return result;
}

async function loadSpoWeights(
  votes: SurveyTallyVote[],
  roleWeighting: Partial<Record<ResponderRole, WeightingMode>>,
  epochNo: number,
  currentEpoch: number
  ,
  options?: {
    provisional?: boolean;
  }
): Promise<Map<string, { weight: number; error?: string }>> {
  const spoIds = Array.from(
    new Set(
      votes
        .filter((vote) => mapVoterTypeToResponderRole(vote.voterType) === "SPO")
        .map((vote) => vote.voterId)
    )
  );

  const result = new Map<string, { weight: number; error?: string }>();
  if (spoIds.length === 0) {
    return result;
  }

  const weightingMode = roleWeighting.SPO;
  if (!weightingMode || weightingMode === "CredentialBased") {
    return result;
  }

  const spoLoadResult = await processInParallel(
    spoIds,
    (poolId) => poolId,
    async (poolId) => {
      if (weightingMode === "StakeBased") {
        const rows = await koiosGet<Array<{ amount?: string | null }>>(
          "/pool_voting_power_history",
          {
            _epoch_no: epochNo,
            _pool_bech32: poolId,
          },
          {
            source: "proposal-survey-tally.spo-weight.pool-voting-power",
          }
        );
        const amount = rows?.[0]?.amount;
        return {
          poolId,
          weight: amount ? Number(BigInt(amount)) / 1_000_000 : 0,
          error: amount
            ? undefined
            : options?.provisional
            ? undefined
            : `Missing endEpoch SPO voting power snapshot for ${poolId}.`,
        };
      }

      const rows = await koiosPost<Array<Record<string, unknown>>>("/pool_info", {
        _pool_bech32_ids: [poolId],
      }, {
        source: "proposal-survey-tally.spo-weight.pool-info",
      });
      const row = rows?.[0];
      const rawLivePledge = row?.live_pledge ?? row?.livePledge ?? row?.pledge;
      const parsed =
        typeof rawLivePledge === "string" || typeof rawLivePledge === "number"
          ? Number(rawLivePledge) / 1_000_000
          : 0;
      return {
        poolId,
        weight: Number.isFinite(parsed) ? parsed : 0,
        error:
          options?.provisional || currentEpoch === epochNo
            ? undefined
            : "PledgeBased tally uses current live pledge because historical pledge snapshots are unavailable in cgov-api.",
      };
    },
    getSurveyTallyKoiosConcurrency()
  );
  for (const loaded of spoLoadResult.successful) {
    result.set(loaded.poolId, {
      weight: loaded.weight,
      error: loaded.error,
    });
  }
  for (const failed of spoLoadResult.failed) {
    result.set(failed.id, {
      weight: 0,
      error:
        options?.provisional
          ? undefined
          : failed.error || `Failed to fetch endEpoch SPO voting power for ${failed.id}.`,
    });
  }

  return result;
}

function mapVoterTypeToResponderRole(voterType: VoterType): ResponderRole {
  if (voterType === "DREP") {
    return "DRep";
  }
  if (voterType === "SPO") {
    return "SPO";
  }
  return "CC";
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
