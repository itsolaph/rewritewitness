/**
 * Live CEGIS / Optimize & Prove stream state.
 *
 * The reducer folds every `CegisProgressEvent` arriving over SSE into one
 * renderable activity object. After the terminal `done` event, the full
 * `CegisRepairResult` / `OptimizeProveResult` replaces the live view.
 */

import type {
  CegisProgressEvent,
  CegisRepairResult,
  NexusCallTelemetry,
  OptimizeProveResult,
} from '@rewritewitness/nexus';

export interface LiveCandidate {
  label: string;
  strategy: string;
  verified: boolean;
  verdict: string | null;
  detail: string | null;
}

export interface LiveRound {
  round: number;
  totalRounds: number | null;
  /** Witnesses the CEGIS loop knew about when the round opened. */
  witnessesAtStart: number;
  witnessesKnown: number;
  rootCauseSummary: string | null;
  telemetry: NexusCallTelemetry | null;
  candidates: LiveCandidate[];
  accepted: boolean | null;
  /** True when a failing round captured a fresh counterexample W_{k+1}. */
  newWitnessCaptured: boolean;
}

export type CegisKind = 'repair' | 'optimize';

export interface CegisActivity {
  kind: CegisKind;
  streaming: boolean;
  rounds: LiveRound[];
  telemetry: NexusCallTelemetry[];
  rootCauseSummary: string | null;
  repairResult: CegisRepairResult | null;
  optimizeResult: OptimizeProveResult | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export function startActivity(kind: CegisKind): CegisActivity {
  return {
    kind,
    streaming: true,
    rounds: [],
    telemetry: [],
    rootCauseSummary: null,
    repairResult: null,
    optimizeResult: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
}

function upsertRound(activity: CegisActivity, round: number): LiveRound {
  const existing = activity.rounds.find((entry) => entry.round === round);
  if (existing !== undefined) return existing;
  const created: LiveRound = {
    round,
    totalRounds: null,
    witnessesAtStart: activity.rounds.length > 0
      ? (activity.rounds[activity.rounds.length - 1]?.witnessesKnown ?? 0)
      : 0,
    witnessesKnown: 0,
    rootCauseSummary: null,
    telemetry: null,
    candidates: [],
    accepted: null,
    newWitnessCaptured: false,
  };
  activity.rounds.push(created);
  return created;
}

export function reduceCegisEvent(
  activity: CegisActivity,
  event: CegisProgressEvent,
): CegisActivity {
  const next: CegisActivity = {
    ...activity,
    rounds: activity.rounds.map((round) => ({
      ...round,
      candidates: [...round.candidates],
    })),
    telemetry: [...activity.telemetry],
  };

  switch (event.type) {
    case 'round_start': {
      const round = upsertRound(next, event.round ?? next.rounds.length + 1);
      round.totalRounds = event.totalRounds ?? round.totalRounds;
      round.witnessesAtStart = event.witnessesKnown ?? round.witnessesAtStart;
      round.witnessesKnown = event.witnessesKnown ?? round.witnessesKnown;
      break;
    }
    case 'nexus_response': {
      if (event.telemetry !== undefined) next.telemetry.push(event.telemetry);
      if (event.rootCauseSummary !== undefined && event.rootCauseSummary !== null) {
        next.rootCauseSummary = event.rootCauseSummary;
      }
      const roundNumber = event.round;
      if (roundNumber !== undefined) {
        const round = upsertRound(next, roundNumber);
        round.telemetry = event.telemetry ?? round.telemetry;
        if (event.rootCauseSummary !== undefined) {
          round.rootCauseSummary = event.rootCauseSummary ?? null;
        }
        round.witnessesKnown = event.witnessesKnown ?? round.witnessesKnown;
      } else if (next.rounds.length === 0) {
        // Optimize & Prove emits one global proposal before any candidate.
        const round = upsertRound(next, 1);
        round.telemetry = event.telemetry ?? round.telemetry;
        round.rootCauseSummary = event.rootCauseSummary ?? null;
      }
      break;
    }
    case 'candidate_verified': {
      const roundNumber = event.round ?? 1;
      const round = upsertRound(next, roundNumber);
      const candidate = event.candidate;
      if (candidate !== undefined) {
        round.candidates.push({
          label: candidate.label,
          strategy: candidate.strategy,
          verified: candidate.verified,
          verdict: candidate.verdict,
          detail: candidate.detail,
        });
      }
      break;
    }
    case 'round_complete': {
      const roundNumber = event.round ?? next.rounds.length;
      const round = upsertRound(next, roundNumber);
      round.accepted = event.accepted ?? round.accepted;
      round.witnessesKnown = event.witnessesKnown ?? round.witnessesKnown;
      round.newWitnessCaptured = round.witnessesKnown > round.witnessesAtStart;
      break;
    }
    case 'done': {
      next.streaming = false;
      next.finishedAt = Date.now();
      if (event.result !== undefined) next.repairResult = event.result;
      if (event.optimizeResult !== undefined) {
        next.optimizeResult = event.optimizeResult;
      }
      break;
    }
    case 'error': {
      next.error = event.message ?? 'The stream reported an unknown error.';
      break;
    }
    default:
      break;
  }

  return next;
}

export interface TelemetrySummary {
  modelsUsed: string[];
  totalCalls: number;
  totalLatencyMs: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCostUsd: number;
  avgTokensPerSecond: number;
}

export function summarizeTelemetry(calls: readonly NexusCallTelemetry[]): TelemetrySummary {
  let totalLatencyMs = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalCostUsd = 0;
  const models = new Set<string>();
  for (const call of calls) {
    totalLatencyMs += call.latencyMs;
    totalPromptTokens += call.promptTokens;
    totalCompletionTokens += call.completionTokens;
    totalCostUsd += call.costUsd;
    if (call.model.length > 0) models.add(call.model);
  }
  return {
    modelsUsed: [...models],
    totalCalls: calls.length,
    totalLatencyMs,
    totalPromptTokens,
    totalCompletionTokens,
    totalCostUsd,
    avgTokensPerSecond:
      totalLatencyMs > 0 ? totalCompletionTokens / (totalLatencyMs / 1000) : 0,
  };
}

export function activityTelemetry(activity: CegisActivity): TelemetrySummary {
  if (activity.kind === 'repair' && activity.repairResult !== null) {
    const nexus = activity.repairResult.nexus;
    return {
      modelsUsed: nexus.modelsUsed,
      totalCalls: nexus.totalCalls,
      totalLatencyMs: nexus.totalLatencyMs,
      totalPromptTokens: nexus.totalPromptTokens,
      totalCompletionTokens: nexus.totalCompletionTokens,
      totalCostUsd: nexus.totalCostUsd,
      avgTokensPerSecond: nexus.avgTokensPerSecond,
    };
  }
  if (activity.kind === 'optimize' && activity.optimizeResult !== null) {
    const nexus = activity.optimizeResult.nexus;
    return {
      modelsUsed: nexus.modelsUsed,
      totalCalls: nexus.totalCalls,
      totalLatencyMs: nexus.totalLatencyMs,
      totalPromptTokens: nexus.totalPromptTokens,
      totalCompletionTokens: nexus.totalCompletionTokens,
      totalCostUsd: nexus.totalCostUsd,
      avgTokensPerSecond: nexus.avgTokensPerSecond,
    };
  }
  return summarizeTelemetry(activity.telemetry);
}
