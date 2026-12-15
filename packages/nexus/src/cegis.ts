/**
 * Counterexample-Guided Inductive Synthesis (CEGIS) for SQL rewrite repair,
 * plus the Optimize & Prove driver.
 *
 * Every candidate the model proposes is treated as untrusted input: it must
 * pass the fail-closed read-only SQL validator, survive a quick replay against
 * every accumulated minimized witness, and then pass a full DuckDB bounded
 * equivalence verification before it is accepted. Nothing is ever accepted on
 * the model's word alone.
 */

import {
  validateReadOnlySql,
  validateSchemaDDL,
  verifySqlEquivalence,
  type BenchmarkResult,
  type RealDatasetReport,
  type TableRow,
  type UniverseDivergence,
  type VerificationReport,
  type VerificationVerdict,
} from '@rewritewitness/core';
import {
  FireworksNexusClient,
  parseJsonResponse,
  type NexusCallTelemetry,
  type NexusClient,
} from './client.js';
import { replayWitness } from './witness.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface CegisRepairRequest {
  schemaDDL: string;
  originalSql: string;
  /** The broken rewrite that should be repaired. */
  rewriteSql: string;
  sqlitePath?: string;
  maxUniverses?: number;
  seed?: number;
  budgetMs?: number;
  /** Maximum CEGIS rounds. Default 3. */
  maxRounds?: number;
}

export interface CegisRunOptions {
  /** Defaults to a live FireworksNexusClient from the environment. */
  client?: NexusClient;
  onProgress?: (event: CegisProgressEvent) => void;
}

export interface AggregateNexusTelemetry {
  totalCalls: number;
  totalLatencyMs: number;
  avgTokensPerSecond: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalReasoningTokens: number;
  totalCachedTokens: number;
  totalCostUsd: number;
  /** Distinct models Nexus routed to across all calls. */
  modelsUsed: string[];
}

export interface CegisSqlCandidate {
  label: string;
  strategy: string;
  sql: string;
}

/** One LLM-proposed candidate and how it fared under real verification. */
export interface CegisCandidateAttempt {
  label: string;
  strategy: string;
  sql: string;
  safetyOk: boolean;
  safetyErrors: string[];
  /** Passed the quick replay against every accumulated witness. */
  passedWitnesses: boolean;
  /** Human-readable reason the quick witness replay failed, if it did. */
  witnessFailure: string | null;
  verified: boolean;
  verdict: VerificationVerdict | null;
  report: VerificationReport | null;
  /** True when the candidate is not (whitespace-insensitively) the original. */
  structurallyDistinctFromOriginal: boolean;
}

export interface CegisRound {
  round: number;
  rootCauseSummary: string;
  candidates: CegisCandidateAttempt[];
  nexus: NexusCallTelemetry | null;
  acceptedCandidateLabel: string | null;
  /** Index into CegisRepairResult.witnesses of the new W_{k+1}, if any. */
  newWitnessIndex: number | null;
}

export type CegisProgressEventType =
  | 'round_start'
  | 'nexus_response'
  | 'candidate_verified'
  | 'round_complete'
  | 'done'
  | 'error';

export interface CegisProgressEvent {
  type: CegisProgressEventType;
  round?: number;
  totalRounds?: number;
  witnessesKnown?: number;
  telemetry?: NexusCallTelemetry;
  rootCauseSummary?: string;
  candidate?: {
    index: number;
    label: string;
    strategy: string;
    verified: boolean;
    verdict: VerificationVerdict | null;
    detail: string | null;
  };
  accepted?: boolean;
  status?: string;
  message?: string;
  /** Full result, present on the terminal "done" event. */
  result?: CegisRepairResult;
  optimizeResult?: OptimizeProveResult;
}

export type CegisOutcome =
  | 'REPAIRED_AND_VERIFIED'
  | 'ALREADY_EQUIVALENT'
  | 'REPAIR_FAILED'
  | 'UNSUPPORTED'
  | 'ERROR';

export interface CegisRepairResult {
  status: CegisOutcome;
  originalSql: string;
  rewriteSql: string;
  /** The verified equivalent repair, when one was found. */
  repairedSql: string | null;
  initialReport: VerificationReport | null;
  /** Full verification report of the accepted repair. */
  finalReport: VerificationReport | null;
  rounds: CegisRound[];
  /** Every accumulated minimized counterexample W_1..W_k. */
  witnesses: UniverseDivergence[];
  nexus: AggregateNexusTelemetry;
  errors: string[];
}

export interface OptimizeProveRequest {
  schemaDDL: string;
  /** The slow query to optimize. */
  originalSql: string;
  sqlitePath?: string;
  maxUniverses?: number;
  seed?: number;
  budgetMs?: number;
  /** CEGIS rounds allowed per promising-but-divergent candidate. Default 2. */
  maxRounds?: number;
}

export interface OptimizeCandidateResult {
  label: string;
  strategy: string;
  sql: string;
  safetyOk: boolean;
  safetyErrors: string[];
  /** First full verification of the raw proposal. */
  report: VerificationReport | null;
  speedup: number | null;
  /** True when a divergence was caught and then repaired by CEGIS. */
  repaired: boolean;
  /** The embedded CEGIS trace, when a repair loop ran for this candidate. */
  cegis: CegisRepairResult | null;
  finalSql: string | null;
  finalReport: VerificationReport | null;
}

export type OptimizeOutcome =
  | 'OPTIMIZED_AND_PROVEN'
  | 'NO_VERIFIED_IMPROVEMENT'
  | 'UNSUPPORTED'
  | 'ERROR';

export interface OptimizeProveResult {
  status: OptimizeOutcome;
  originalSql: string;
  best: OptimizeCandidateResult | null;
  benchmark: BenchmarkResult | null;
  candidates: OptimizeCandidateResult[];
  nexus: AggregateNexusTelemetry;
  rootCauseSummary: string;
  errors: string[];
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

const DEFAULT_MAX_ROUNDS = 3;
const DEFAULT_OPTIMIZE_REPAIR_ROUNDS = 2;
const MAX_CANDIDATES_PER_ROUND = 5;
/** Multiple SQL candidates plus JSON scaffolding need headroom. */
const PROPOSAL_MAX_TOKENS = 6144;

interface CoreVerifyParams {
  schemaDDL: string;
  originalSql: string;
  sqlitePath?: string;
  maxUniverses?: number;
  seed?: number;
  budgetMs?: number;
  mode: 'verify' | 'optimize';
}

interface LoopRunArgs extends CoreVerifyParams {
  rewriteSql: string;
  initialReport: VerificationReport;
  witnesses: UniverseDivergence[];
  maxRounds: number;
  client: NexusClient;
  onProgress?: (event: CegisProgressEvent) => void;
  telemetry: TelemetryRecorder;
}

interface LoopRunOutcome {
  status: 'REPAIRED_AND_VERIFIED' | 'REPAIR_FAILED';
  rounds: CegisRound[];
  witnesses: UniverseDivergence[];
  repairedSql: string | null;
  finalReport: VerificationReport | null;
  errors: string[];
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function normalizeSqlForCompare(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().toLowerCase();
}

function structurallyDistinct(candidateSql: string, originalSql: string): boolean {
  return normalizeSqlForCompare(candidateSql) !== normalizeSqlForCompare(originalSql);
}

class TelemetryRecorder {
  private readonly calls: NexusCallTelemetry[] = [];

  record(call: NexusCallTelemetry): void {
    this.calls.push(call);
  }

  snapshot(): AggregateNexusTelemetry {
    let totalLatencyMs = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalReasoningTokens = 0;
    let totalCachedTokens = 0;
    let totalCostUsd = 0;
    const models = new Set<string>();

    for (const call of this.calls) {
      totalLatencyMs += call.latencyMs;
      totalPromptTokens += call.promptTokens;
      totalCompletionTokens += call.completionTokens;
      totalReasoningTokens += call.reasoningTokens;
      totalCachedTokens += call.cachedTokens;
      totalCostUsd += call.costUsd;
      if (call.model.length > 0) models.add(call.model);
    }

    return {
      totalCalls: this.calls.length,
      totalLatencyMs,
      avgTokensPerSecond:
        totalLatencyMs > 0
          ? totalCompletionTokens / (totalLatencyMs / 1000)
          : 0,
      totalPromptTokens,
      totalCompletionTokens,
      totalReasoningTokens,
      totalCachedTokens,
      totalCostUsd,
      modelsUsed: [...models],
    };
  }
}

// ---------------------------------------------------------------------------
// Nexus prompt construction and response parsing
// ---------------------------------------------------------------------------

function buildRepairSystemPrompt(roundNumber: number): string {
  const candidateRule =
    roundNumber <= 1
      ? 'Provide exactly 1 candidate — your single best repair. Keep rootCauseSummary under 15 words and strategy under 10 words.'
      : 'Provide 2 distinct candidates. Keep rootCauseSummary under 20 words and each strategy under 12 words.';

  return `You are RewriteWitness's CEGIS repair engine. You repair broken SQL rewrites using concrete, minimized counterexample witnesses produced by a DuckDB equivalence fuzzer.

Rules:
- Each candidate must be a SINGLE read-only statement: SELECT or WITH ... SELECT. No DDL, no DML, no ATTACH/PRAGMA/COPY. Unsafe SQL is rejected automatically.
- Preserve the structural style of the broken rewrite where possible and avoid returning the original query verbatim (prefer an equivalent form such as IS [NOT] DISTINCT FROM, a pre-aggregated or filtered CTE/subquery, CASE/FILTER, or DISTINCT semi-join).
- Every accumulated witness must pass simultaneously; fixing one while breaking another will be caught and fed back to you.
- Pay close attention to SQL NULL semantics (three-valued logic), empty groups, row multiplicity from joins, and duplicate bags.

Respond with ONLY valid JSON, no prose:
{"rootCauseSummary": "<short diagnosis>", "candidates": [{"label": "<short label>", "strategy": "<short strategy>", "sql": "<the repaired query>"}]}
${candidateRule} Keep the SQL compact: no comments, no explanations inside the SQL. The JSON must be complete and syntactically valid.`;
}

const OPTIMIZE_SYSTEM_PROMPT = `You are RewriteWitness's Optimize & Prove engine. Given a slow SQL query and its schema, propose faster, structurally rewritten alternatives (for example: replace correlated subqueries with pre-aggregated CTEs joined once, replace IN with EXISTS, pre-aggregate before joining).

Rules:
- Each candidate must be a SINGLE read-only statement: SELECT or WITH ... SELECT. No DDL/DML. Unsafe SQL is rejected automatically.
- Preserve EXACT semantics: NULL handling (three-valued logic), empty groups, row multiplicity from joins, duplicate bags, and the output column names, order, and types.
- Keep the same output columns in the same order as the original query.

Respond with ONLY valid JSON, no prose:
{"rootCauseSummary": "<one short paragraph>", "candidates": [{"label": "<short label>", "strategy": "<what makes it faster>", "sql": "<the optimized query>"}]}
Provide 2 or 3 candidates. Keep rootCauseSummary under 40 words and each strategy under 20 words. Keep the SQL compact: no comments, no explanations inside the SQL. The JSON must be complete and syntactically valid.`;

function renderRows(rows: readonly TableRow[], limit = 12): string {
  if (rows.length === 0) return '(no rows)';
  const shown = rows.slice(0, limit).map((row) => JSON.stringify(row));
  if (rows.length > limit) shown.push(`… ${rows.length - limit} more row(s)`);
  return shown.join('\n');
}

function renderWitness(witness: UniverseDivergence, index: number): string {
  const parts: string[] = [];
  parts.push(
    `### Witness ${index + 1} — divergence category: ${witness.diff.category} ` +
      `(${witness.minimalRows} minimal row(s), minimized from ${witness.originalRowsBeforeMinimize} in ${witness.minimizationIterations} iterations, fuzzer strategy: ${witness.strategy})`,
  );
  for (const [tableName, rows] of Object.entries(witness.witness.tables)) {
    parts.push(`Table ${tableName} (${rows.length} row(s)):`);
    parts.push(renderRows(rows));
  }
  const diff = witness.diff;
  parts.push(
    `Original query output: ${diff.origRowCount} row(s). Broken rewrite output: ${diff.rewriteRowCount} row(s).`,
  );
  parts.push('Rows ONLY in the original output (wrongly dropped or changed by the rewrite):');
  parts.push(renderRows(diff.onlyInOriginal));
  parts.push('Rows ONLY in the rewrite output (wrongly added or changed by the rewrite):');
  parts.push(renderRows(diff.onlyInRewrite));
  if (witness.originalError !== null) {
    parts.push(`Original query error: ${witness.originalError}`);
  }
  if (witness.rewriteError !== null) {
    parts.push(`Broken rewrite error: ${witness.rewriteError}`);
  }
  return parts.join('\n');
}

function renderRealDatasetNote(realDataset: RealDatasetReport | null): string {
  if (realDataset === null || !realDataset.available) return '';
  const lines = [
    `Real dataset: ${realDataset.path} — original returned ${realDataset.origRowCount} row(s), rewrite returned ${realDataset.rewriteRowCount} row(s); equivalent: ${realDataset.equivalent} (category: ${realDataset.category}).`,
  ];
  if (realDataset.diff !== null) {
    lines.push('Rows only in the original output on the real dataset:');
    lines.push(renderRows(realDataset.diff.onlyInOriginal));
    lines.push('Rows only in the rewrite output on the real dataset:');
    lines.push(renderRows(realDataset.diff.onlyInRewrite));
  }
  return lines.join('\n');
}

function buildRepairUserPrompt(
  args: LoopRunArgs,
  witnesses: readonly UniverseDivergence[],
): string {
  const parts: string[] = [];
  parts.push('## Schema DDL');
  parts.push(args.schemaDDL.trim());
  parts.push('');
  parts.push('## Original query (ground truth semantics)');
  parts.push(args.originalSql.trim());
  parts.push('');
  parts.push('## Broken rewrite (diverges from the original)');
  parts.push(args.rewriteSql.trim());
  parts.push('');

  if (witnesses.length > 0) {
    parts.push(`## Minimized counterexample witnesses (${witnesses.length})`);
    parts.push(
      'Each witness is a complete tiny database on which the original and the broken rewrite produce different outputs. Your repair must agree with the original query on ALL of them.',
    );
    witnesses.forEach((witness, index) => {
      parts.push('');
      parts.push(renderWitness(witness, index));
    });
  } else {
    parts.push('## Divergence evidence');
    parts.push(
      'No minimized synthetic witness is available, but the pair diverges. Details:',
    );
  }

  const realNote = renderRealDatasetNote(args.initialReport.realDataset);
  if (realNote.length > 0) {
    parts.push('');
    parts.push(realNote);
  }

  parts.push('');
  parts.push(
    'Repair the broken rewrite. Respond with ONLY the JSON object described in the system message.',
  );
  return parts.join('\n');
}

function buildOptimizeUserPrompt(args: OptimizeProveRequest): string {
  const parts: string[] = [];
  parts.push('## Schema DDL');
  parts.push(args.schemaDDL.trim());
  parts.push('');
  parts.push('## Slow original query to optimize');
  parts.push(args.originalSql.trim());
  if (args.sqlitePath) {
    parts.push('');
    parts.push(
      `A real dataset is available at ${args.sqlitePath}; benchmark timings will be measured against it.`,
    );
  }
  parts.push('');
  parts.push(
    'Propose faster rewrites that are exactly equivalent. Respond with ONLY the JSON object described in the system message.',
  );
  return parts.join('\n');
}

interface ProposalResponse {
  rootCauseSummary: string;
  candidates: CegisSqlCandidate[];
}

/** Parse and strictly shape-check a proposal response. Fails closed. */
function parseProposal(text: string): ProposalResponse {
  const raw = parseJsonResponse<unknown>(text);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Nexus JSON response was not an object.');
  }
  const record = raw as Record<string, unknown>;

  const rootCauseSummary =
    typeof record['rootCauseSummary'] === 'string' &&
    record['rootCauseSummary'].trim().length > 0
      ? record['rootCauseSummary'].trim()
      : '(no root cause summary provided)';

  const candidatesRaw = record['candidates'];
  if (!Array.isArray(candidatesRaw) || candidatesRaw.length === 0) {
    throw new Error(
      'Nexus JSON response has no "candidates" array; refusing to guess a repair.',
    );
  }

  const candidates: CegisSqlCandidate[] = [];
  for (const entry of candidatesRaw.slice(0, MAX_CANDIDATES_PER_ROUND)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const candidateRecord = entry as Record<string, unknown>;
    const sql =
      typeof candidateRecord['sql'] === 'string'
        ? candidateRecord['sql'].trim()
        : '';
    if (sql.length === 0) continue;
    candidates.push({
      label:
        typeof candidateRecord['label'] === 'string' &&
        candidateRecord['label'].trim().length > 0
          ? candidateRecord['label'].trim()
          : `candidate ${candidates.length + 1}`,
      strategy:
        typeof candidateRecord['strategy'] === 'string'
          ? candidateRecord['strategy'].trim()
          : '',
      sql,
    });
  }

  if (candidates.length === 0) {
    throw new Error(
      'Nexus JSON response contained no candidate with a usable "sql" field.',
    );
  }

  return { rootCauseSummary, candidates };
}

/** Structurally distinct candidates are tried before verbatim-original ones. */
function orderCandidates(
  candidates: readonly CegisSqlCandidate[],
  originalSql: string,
): CegisSqlCandidate[] {
  const distinct: CegisSqlCandidate[] = [];
  const sameAsOriginal: CegisSqlCandidate[] = [];
  for (const candidate of candidates) {
    if (structurallyDistinct(candidate.sql, originalSql)) distinct.push(candidate);
    else sameAsOriginal.push(candidate);
  }
  return [...distinct, ...sameAsOriginal];
}

// ---------------------------------------------------------------------------
// Candidate evaluation
// ---------------------------------------------------------------------------

async function evaluateCandidate(
  args: CoreVerifyParams,
  candidate: CegisSqlCandidate,
  witnesses: readonly UniverseDivergence[],
): Promise<CegisCandidateAttempt> {
  const safety = validateReadOnlySql(candidate.sql);
  const attempt: CegisCandidateAttempt = {
    label: candidate.label,
    strategy: candidate.strategy,
    sql: candidate.sql,
    safetyOk: safety.ok,
    safetyErrors: safety.errors,
    passedWitnesses: false,
    witnessFailure: null,
    verified: false,
    verdict: null,
    report: null,
    structurallyDistinctFromOriginal: structurallyDistinct(
      candidate.sql,
      args.originalSql,
    ),
  };

  if (!safety.ok) return attempt;

  // Quick check: the candidate must fix every witness accumulated so far.
  for (let index = 0; index < witnesses.length; index += 1) {
    const witness = witnesses[index];
    if (witness === undefined) continue;
    const replay = await replayWitness({
      schemaDDL: args.schemaDDL,
      witness: witness.witness,
      originalSql: args.originalSql,
      rewriteSql: candidate.sql,
    });
    if (!replay.equivalent) {
      attempt.witnessFailure = `still diverges on witness ${index + 1} (${replay.category})`;
      return attempt;
    }
  }
  attempt.passedWitnesses = true;

  // Full bounded equivalence verification with real DuckDB.
  const report = await verifySqlEquivalence({
    schemaDDL: args.schemaDDL,
    originalSql: args.originalSql,
    rewriteSql: candidate.sql,
    sqlitePath: args.sqlitePath,
    maxUniverses: args.maxUniverses,
    seed: args.seed,
    budgetMs: args.budgetMs,
    mode: args.mode,
  });
  attempt.report = report;
  attempt.verdict = report.verdict;
  if (report.verdict === 'EQUIVALENT_BOUNDED') {
    attempt.verified = true;
  }
  return attempt;
}

// ---------------------------------------------------------------------------
// The CEGIS loop
// ---------------------------------------------------------------------------

async function runCegisLoop(args: LoopRunArgs): Promise<LoopRunOutcome> {
  const witnesses: UniverseDivergence[] = [...args.witnesses];
  const rounds: CegisRound[] = [];
  const errors: string[] = [];
  const emit = (event: CegisProgressEvent): void => {
    args.onProgress?.(event);
  };

  for (
    let roundNumber = 1;
    roundNumber <= args.maxRounds;
    roundNumber += 1
  ) {
    emit({
      type: 'round_start',
      round: roundNumber,
      totalRounds: args.maxRounds,
      witnessesKnown: witnesses.length,
    });

    let proposal: ProposalResponse;
    let telemetry: NexusCallTelemetry;
    try {
      const response = await args.client.chat(
        [
          { role: 'system', content: buildRepairSystemPrompt(roundNumber) },
          {
            role: 'user',
            content: buildRepairUserPrompt(args, witnesses),
          },
        ],
        { maxTokens: PROPOSAL_MAX_TOKENS },
      );
      telemetry = response.telemetry;
      args.telemetry.record(response.telemetry);
      proposal = parseProposal(response.text);
    } catch (error) {
      const message = `Round ${roundNumber}: ${errorMessage(error)}`;
      errors.push(message);
      emit({ type: 'error', round: roundNumber, message });
      return {
        status: 'REPAIR_FAILED',
        rounds,
        witnesses,
        repairedSql: null,
        finalReport: null,
        errors,
      };
    }

    emit({
      type: 'nexus_response',
      round: roundNumber,
      telemetry,
      rootCauseSummary: proposal.rootCauseSummary,
      witnessesKnown: witnesses.length,
    });

    const ordered = orderCandidates(proposal.candidates, args.originalSql);
    const attempts: CegisCandidateAttempt[] = [];
    let accepted: CegisCandidateAttempt | null = null;

    for (let index = 0; index < ordered.length; index += 1) {
      const candidate = ordered[index];
      if (candidate === undefined) continue;
      const attempt = await evaluateCandidate(args, candidate, witnesses);
      attempts.push(attempt);

      const detail = attempt.witnessFailure
        ? attempt.witnessFailure
        : attempt.safetyOk
          ? `verified: ${attempt.verdict ?? 'unknown'}`
          : `rejected by the SQL safety validator: ${attempt.safetyErrors.join(' ')}`;
      emit({
        type: 'candidate_verified',
        round: roundNumber,
        candidate: {
          index,
          label: attempt.label,
          strategy: attempt.strategy,
          verified: attempt.verified,
          verdict: attempt.verdict,
          detail,
        },
      });

      if (attempt.verified) {
        accepted = attempt;
        break;
      }
    }

    if (accepted !== null && accepted.report !== null) {
      rounds.push({
        round: roundNumber,
        rootCauseSummary: proposal.rootCauseSummary,
        candidates: attempts,
        nexus: telemetry,
        acceptedCandidateLabel: accepted.label,
        newWitnessIndex: null,
      });
      emit({
        type: 'round_complete',
        round: roundNumber,
        accepted: true,
        witnessesKnown: witnesses.length,
      });
      return {
        status: 'REPAIRED_AND_VERIFIED',
        rounds,
        witnesses,
        repairedSql: accepted.sql,
        finalReport: accepted.report,
        errors,
      };
    }

    // Every candidate failed. Capture a new minimized witness W_{k+1} from the
    // best candidate so the next round is guided by fresh evidence.
    let best: CegisCandidateAttempt | undefined;
    for (const attempt of attempts) {
      if (!attempt.safetyOk) continue;
      if (attempt.report !== null) {
        best = attempt;
        break;
      }
      if (best === undefined) best = attempt;
    }

    if (best === undefined) {
      errors.push(
        `Round ${roundNumber}: every proposed candidate was rejected by the fail-closed SQL safety validator.`,
      );
      rounds.push({
        round: roundNumber,
        rootCauseSummary: proposal.rootCauseSummary,
        candidates: attempts,
        nexus: telemetry,
        acceptedCandidateLabel: null,
        newWitnessIndex: null,
      });
      emit({
        type: 'round_complete',
        round: roundNumber,
        accepted: false,
        witnessesKnown: witnesses.length,
      });
      return {
        status: 'REPAIR_FAILED',
        rounds,
        witnesses,
        repairedSql: null,
        finalReport: null,
        errors,
      };
    }

    let newWitness: UniverseDivergence | null = null;
    if (best.report !== null) {
      newWitness = best.report.firstDivergence;
      if (best.report.verdict === 'UNSUPPORTED') {
        errors.push(
          `Round ${roundNumber}: the best candidate was rejected by the verifier: ${best.report.errors.join(' ')}`,
        );
      }
    } else {
      // The candidate failed the quick witness replay before a full report
      // existed; verify it fully to obtain its own minimized witness.
      const report = await verifySqlEquivalence({
        schemaDDL: args.schemaDDL,
        originalSql: args.originalSql,
        rewriteSql: best.sql,
        sqlitePath: args.sqlitePath,
        maxUniverses: args.maxUniverses,
        seed: args.seed,
        budgetMs: args.budgetMs,
        mode: args.mode,
      });
      best.report = report;
      best.verdict = report.verdict;
      if (report.verdict === 'UNSUPPORTED') {
        errors.push(
          `Round ${roundNumber}: the best candidate was rejected by the verifier: ${report.errors.join(' ')}`,
        );
      }
      newWitness = report.firstDivergence;
    }

    if (newWitness === null) {
      errors.push(
        `Round ${roundNumber}: no candidate passed and no new counterexample could be extracted; stopping.`,
      );
      rounds.push({
        round: roundNumber,
        rootCauseSummary: proposal.rootCauseSummary,
        candidates: attempts,
        nexus: telemetry,
        acceptedCandidateLabel: null,
        newWitnessIndex: null,
      });
      emit({
        type: 'round_complete',
        round: roundNumber,
        accepted: false,
        witnessesKnown: witnesses.length,
      });
      return {
        status: 'REPAIR_FAILED',
        rounds,
        witnesses,
        repairedSql: null,
        finalReport: null,
        errors,
      };
    }

    witnesses.push(newWitness);
    rounds.push({
      round: roundNumber,
      rootCauseSummary: proposal.rootCauseSummary,
      candidates: attempts,
      nexus: telemetry,
      acceptedCandidateLabel: null,
      newWitnessIndex: witnesses.length - 1,
    });
    emit({
      type: 'round_complete',
      round: roundNumber,
      accepted: false,
      witnessesKnown: witnesses.length,
    });
  }

  errors.push(
    `CEGIS exhausted ${args.maxRounds} round(s) without a verified repair.`,
  );
  return {
    status: 'REPAIR_FAILED',
    rounds,
    witnesses,
    repairedSql: null,
    finalReport: null,
    errors,
  };
}

function emptyTelemetry(): AggregateNexusTelemetry {
  return {
    totalCalls: 0,
    totalLatencyMs: 0,
    avgTokensPerSecond: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalReasoningTokens: 0,
    totalCachedTokens: 0,
    totalCostUsd: 0,
    modelsUsed: [],
  };
}

function unsupportedResult(
  request: CegisRepairRequest,
  errors: string[],
): CegisRepairResult {
  return {
    status: 'UNSUPPORTED',
    originalSql: request.originalSql,
    rewriteSql: request.rewriteSql,
    repairedSql: null,
    initialReport: null,
    finalReport: null,
    rounds: [],
    witnesses: [],
    nexus: emptyTelemetry(),
    errors,
  };
}

function loopOutcomeToResult(
  originalSql: string,
  rewriteSql: string,
  outcome: LoopRunOutcome,
  initialReport: VerificationReport,
  telemetry: TelemetryRecorder,
): CegisRepairResult {
  return {
    status: outcome.status,
    originalSql,
    rewriteSql,
    repairedSql: outcome.repairedSql,
    initialReport,
    finalReport: outcome.finalReport,
    rounds: outcome.rounds,
    witnesses: outcome.witnesses,
    nexus: telemetry.snapshot(),
    errors: outcome.errors,
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Repair a divergent rewrite with Counterexample-Guided Inductive Synthesis.
 *
 * 1. Verifies (originalSql, rewriteSql) with real DuckDB. If already
 *    EQUIVALENT_BOUNDED, returns immediately with zero Nexus calls.
 * 2. If the schema or the original query fail the safety validator, fails
 *    closed immediately with zero Nexus calls.
 * 3. Otherwise runs up to `maxRounds` (default 3) CEGIS rounds, accumulating
 *    minimized witnesses and re-prompting with all of them until a candidate
 *    passes full bounded verification.
 */
export async function repairWithCegis(
  request: CegisRepairRequest,
  options: CegisRunOptions = {},
): Promise<CegisRepairResult> {
  const client = options.client ?? new FireworksNexusClient();
  const telemetry = new TelemetryRecorder();
  const emit = (event: CegisProgressEvent): void => {
    options.onProgress?.(event);
  };

  const core: CoreVerifyParams = {
    schemaDDL: request.schemaDDL,
    originalSql: request.originalSql,
    sqlitePath: request.sqlitePath,
    maxUniverses: request.maxUniverses,
    seed: request.seed,
    budgetMs: request.budgetMs,
    mode: 'verify',
  };

  // Fail closed before any Nexus call when the input itself is unusable.
  const schemaSafety = validateSchemaDDL(request.schemaDDL);
  const originalSafety = validateReadOnlySql(request.originalSql);
  const preErrors = [
    ...schemaSafety.errors.map((error) => `Schema: ${error}`),
    ...originalSafety.errors.map((error) => `Original query: ${error}`),
  ];
  if (preErrors.length > 0) {
    const result = unsupportedResult(request, preErrors);
    emit({ type: 'done', status: result.status, result });
    return result;
  }

  const initialReport = await verifySqlEquivalence({
    ...core,
    rewriteSql: request.rewriteSql,
  });

  if (initialReport.verdict === 'UNSUPPORTED') {
    const result: CegisRepairResult = {
      status: 'UNSUPPORTED',
      originalSql: request.originalSql,
      rewriteSql: request.rewriteSql,
      repairedSql: null,
      initialReport,
      finalReport: null,
      rounds: [],
      witnesses: [],
      nexus: telemetry.snapshot(),
      errors: [
        ...initialReport.errors,
        'Failing closed: the request was rejected before any Nexus call.',
      ],
    };
    emit({ type: 'done', status: result.status, result });
    return result;
  }

  if (initialReport.equivalent) {
    const result: CegisRepairResult = {
      status: 'ALREADY_EQUIVALENT',
      originalSql: request.originalSql,
      rewriteSql: request.rewriteSql,
      repairedSql: request.rewriteSql,
      initialReport,
      finalReport: initialReport,
      rounds: [],
      witnesses: [],
      nexus: telemetry.snapshot(),
      errors: [],
    };
    emit({ type: 'done', status: result.status, result });
    return result;
  }

  const witnesses =
    initialReport.firstDivergence !== null
      ? [initialReport.firstDivergence]
      : [];

  const outcome = await runCegisLoop({
    ...core,
    rewriteSql: request.rewriteSql,
    initialReport,
    witnesses,
    maxRounds: request.maxRounds ?? DEFAULT_MAX_ROUNDS,
    client,
    onProgress: options.onProgress,
    telemetry,
  });

  const result = loopOutcomeToResult(
    request.originalSql,
    request.rewriteSql,
    outcome,
    initialReport,
    telemetry,
  );
  emit({ type: 'done', status: result.status, result });
  return result;
}

/**
 * Optimize & Prove: propose faster rewrites of a slow query with Nexus, then
 * prove each one equivalent with real DuckDB (including a benchmark against
 * the real dataset). Promising candidates that hit an edge-case divergence are
 * fed through a CEGIS repair round; only verified-equivalent rewrites with a
 * real measured speedup are returned.
 */
export async function optimizeAndProve(
  request: OptimizeProveRequest,
  options: CegisRunOptions = {},
): Promise<OptimizeProveResult> {
  const client = options.client ?? new FireworksNexusClient();
  const telemetry = new TelemetryRecorder();
  const emit = (event: CegisProgressEvent): void => {
    options.onProgress?.(event);
  };

  const core: CoreVerifyParams = {
    schemaDDL: request.schemaDDL,
    originalSql: request.originalSql,
    sqlitePath: request.sqlitePath,
    maxUniverses: request.maxUniverses,
    seed: request.seed,
    budgetMs: request.budgetMs,
    mode: 'optimize',
  };

  const schemaSafety = validateSchemaDDL(request.schemaDDL);
  const originalSafety = validateReadOnlySql(request.originalSql);
  const preErrors = [
    ...schemaSafety.errors.map((error) => `Schema: ${error}`),
    ...originalSafety.errors.map((error) => `Original query: ${error}`),
  ];
  if (preErrors.length > 0) {
    const result: OptimizeProveResult = {
      status: 'UNSUPPORTED',
      originalSql: request.originalSql,
      best: null,
      benchmark: null,
      candidates: [],
      nexus: emptyTelemetry(),
      rootCauseSummary: '',
      errors: preErrors,
    };
    emit({ type: 'done', status: result.status, optimizeResult: result });
    return result;
  }

  let proposal: ProposalResponse;
  try {
    const response = await client.chat(
      [
        { role: 'system', content: OPTIMIZE_SYSTEM_PROMPT },
        { role: 'user', content: buildOptimizeUserPrompt(request) },
      ],
      { maxTokens: PROPOSAL_MAX_TOKENS },
    );
    telemetry.record(response.telemetry);
    proposal = parseProposal(response.text);
    emit({
      type: 'nexus_response',
      telemetry: response.telemetry,
      rootCauseSummary: proposal.rootCauseSummary,
    });
  } catch (error) {
    const message = `Optimization proposal failed: ${errorMessage(error)}`;
    emit({ type: 'error', message });
    const result: OptimizeProveResult = {
      status: 'ERROR',
      originalSql: request.originalSql,
      best: null,
      benchmark: null,
      candidates: [],
      nexus: telemetry.snapshot(),
      rootCauseSummary: '',
      errors: [message],
    };
    emit({ type: 'done', status: result.status, optimizeResult: result });
    return result;
  }

  const errors: string[] = [];
  const candidates: OptimizeCandidateResult[] = [];
  const ordered = orderCandidates(proposal.candidates, request.originalSql);

  for (let index = 0; index < ordered.length; index += 1) {
    const candidate = ordered[index];
    if (candidate === undefined) continue;

    const safety = validateReadOnlySql(candidate.sql);
    const entry: OptimizeCandidateResult = {
      label: candidate.label,
      strategy: candidate.strategy,
      sql: candidate.sql,
      safetyOk: safety.ok,
      safetyErrors: safety.errors,
      report: null,
      speedup: null,
      repaired: false,
      cegis: null,
      finalSql: null,
      finalReport: null,
    };

    if (!safety.ok) {
      errors.push(
        `Candidate "${candidate.label}" was rejected by the SQL safety validator: ${safety.errors.join(' ')}`,
      );
      candidates.push(entry);
      continue;
    }

    emit({
      type: 'round_start',
      round: index + 1,
      totalRounds: ordered.length,
      witnessesKnown: 0,
    });

    const report = await verifySqlEquivalence({
      ...core,
      rewriteSql: candidate.sql,
    });
    entry.report = report;

    if (report.verdict === 'EQUIVALENT_BOUNDED') {
      entry.finalSql = candidate.sql;
      entry.finalReport = report;
      entry.speedup = report.benchmark?.speedup ?? null;
      emit({
        type: 'candidate_verified',
        round: index + 1,
        candidate: {
          index,
          label: entry.label,
          strategy: entry.strategy,
          verified: true,
          verdict: report.verdict,
          detail:
            report.benchmark !== null
              ? `equivalent; speedup ${report.benchmark.speedup.toFixed(2)}x`
              : 'equivalent',
        },
      });
      candidates.push(entry);
      continue;
    }

    if (report.verdict === 'UNSUPPORTED') {
      errors.push(
        `Candidate "${candidate.label}" was rejected by the verifier: ${report.errors.join(' ')}`,
      );
      candidates.push(entry);
      continue;
    }

    // Divergent: if we have a minimized witness, run a CEGIS repair round.
    if (report.firstDivergence !== null) {
      const outcome = await runCegisLoop({
        ...core,
        rewriteSql: candidate.sql,
        initialReport: report,
        witnesses: [report.firstDivergence],
        maxRounds: request.maxRounds ?? DEFAULT_OPTIMIZE_REPAIR_ROUNDS,
        client,
        onProgress: options.onProgress,
        telemetry,
      });
      entry.cegis = loopOutcomeToResult(
        request.originalSql,
        candidate.sql,
        outcome,
        report,
        telemetry,
      );

      if (outcome.status === 'REPAIRED_AND_VERIFIED') {
        entry.repaired = true;
        entry.finalSql = outcome.repairedSql;
        entry.finalReport = outcome.finalReport;
        entry.speedup =
          outcome.finalReport?.benchmark?.speedup ??
          report.benchmark?.speedup ??
          null;
        emit({
          type: 'candidate_verified',
          round: index + 1,
          candidate: {
            index,
            label: entry.label,
            strategy: entry.strategy,
            verified: true,
            verdict: 'EQUIVALENT_BOUNDED',
            detail: 'divergence caught and repaired by CEGIS, then verified equivalent',
          },
        });
      } else {
        errors.push(
          `Candidate "${candidate.label}" diverged and could not be repaired: ${outcome.errors.join(' ')}`,
        );
        emit({
          type: 'candidate_verified',
          round: index + 1,
          candidate: {
            index,
            label: entry.label,
            strategy: entry.strategy,
            verified: false,
            verdict: report.verdict,
            detail: 'diverged; CEGIS repair did not converge',
          },
        });
      }
    } else {
      errors.push(
        `Candidate "${candidate.label}" diverged on the real dataset and no minimized witness was available for a repair round.`,
      );
      emit({
        type: 'candidate_verified',
        round: index + 1,
        candidate: {
          index,
          label: entry.label,
          strategy: entry.strategy,
          verified: false,
          verdict: report.verdict,
          detail: 'diverged with no reproducible witness',
        },
      });
    }

    emit({
      type: 'round_complete',
      round: index + 1,
      accepted: entry.repaired || entry.finalSql !== null,
    });
    candidates.push(entry);
  }

  const verified = candidates.filter(
    (entry) => entry.finalSql !== null && entry.finalReport?.equivalent === true,
  );
  const best =
    verified.length > 0
      ? verified.reduce((left, right) =>
          (right.speedup ?? Number.NEGATIVE_INFINITY) >
          (left.speedup ?? Number.NEGATIVE_INFINITY)
            ? right
            : left,
        )
      : null;

  const result: OptimizeProveResult = {
    status: best !== null ? 'OPTIMIZED_AND_PROVEN' : 'NO_VERIFIED_IMPROVEMENT',
    originalSql: request.originalSql,
    best,
    benchmark: best?.finalReport?.benchmark ?? null,
    candidates,
    nexus: telemetry.snapshot(),
    rootCauseSummary: proposal.rootCauseSummary,
    errors,
  };
  emit({ type: 'done', status: result.status, optimizeResult: result });
  return result;
}
