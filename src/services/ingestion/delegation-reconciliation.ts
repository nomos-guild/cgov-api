import type { KoiosAccountInfo } from "../../types/koios.types";
import { isCardanoAlwaysDelegationDrepId } from "./drep-sync.service";

type Registration = { registeredAt?: number; deregisteredAt?: number };

/** Compare epochs conservatively. A stake delegation has no intra-epoch ordering. */
export function registrationHistory(
  events: Array<{ drepId: string; action: string; epochNo: number }>
) {
  const history = new Map<string, Registration>();
  for (const { drepId, action, epochNo } of events) {
    if (action !== "registration" && action !== "deregistration") continue;
    const state = history.get(drepId) ?? {};
    const key = action === "registration" ? "registeredAt" : "deregisteredAt";
    state[key] = Math.max(state[key] ?? -1, epochNo);
    history.set(drepId, state);
  }
  return history;
}

// A retired DRep can still appear in /drep_delegators. Never use that list
// alone to establish or refresh an assignment from an earlier registration.
export function conflictsWithRegistration(
  life: Registration | undefined,
  epoch: number | null | undefined
) {
  if (!life) return false;
  const { registeredAt, deregisteredAt } = life;
  if (deregisteredAt != null && (registeredAt == null || registeredAt <= deregisteredAt)) {
    return true;
  }
  if (epoch == null) return deregisteredAt != null;
  return registeredAt != null && epoch < registeredAt;
}

/** Only used when the address is absent from a successful full scan. */
export function corroboratesExit(
  account: KoiosAccountInfo,
  epoch: number | null,
  life: Registration | undefined
) {
  const evidence = accountEvidence(account);
  if (evidence === "unregistered" || evidence === "built-in") return true;
  // Registered + null is ambiguous unless this specific assignment predates
  // a completed deregistration and re-registration cycle.
  return account.status === "registered" && account.delegated_drep === null &&
    epoch != null && epoch >= 0 && life?.deregisteredAt != null && life.registeredAt != null &&
    epoch < life.deregisteredAt && life.deregisteredAt < life.registeredAt;
}

// A registered account can report null while the DRep still lists the stake.
// Only explicit evidence of leaving tracked delegation can corroborate absence.
export function accountEvidence(info: KoiosAccountInfo): "unregistered" | "built-in" | "unknown" | "delegated" {
  const target = info.delegated_drep;
  if (target === null && info.status === "not registered") return "unregistered";
  if (typeof target !== "string" || !target.trim() || info.status !== "registered") {
    return "unknown";
  }
  return isCardanoAlwaysDelegationDrepId(target) ? "built-in" : "delegated";
}

/** Only a complete scan may call this. New addresses cannot mask missing old ones. */
export function assessDelegationCoverage(
  active: number,
  covered: number,
  candidates: number
) {
  const coverageRatio = active ? covered / active : 1;
  const clearRatio = active ? candidates / active : 0;
  const reasons: string[] = [];
  if (covered > active || covered + candidates > active) reasons.push("invalid-snapshot-cardinality");
  if (active && !covered) reasons.push("empty-snapshot-with-active-state");
  if (active >= 200 && coverageRatio < 0.9) reasons.push("low-coverage-ratio");
  if (clearRatio > 0.35) reasons.push("high-clear-ratio");
  return {
    activeDelegationStateCount: active,
    coveredActiveStakes: covered,
    missingActiveStakes: active - covered,
    toClearCount: candidates,
    coverageRatio,
    clearRatio,
    reasons,
  };
}
