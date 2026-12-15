#!/usr/bin/env node
// RewriteWitness CEGIS Repair Eval Runner
// Follows eval-hillclimb / report-schema.md contract:
// - Invokes real production entry point: repairWithCegis (@rewritewitness/nexus)
// - Independent programmatic end-state grader: DuckDB verifySqlEquivalence on held-out seed 99991
// - Supports --mode live | oracle | null for pre-flight oracle (~100%) and null (~0%) sanity checks
// - Crash-safe row append, idempotent (case, rep) resume, errors.jsonl separation, --approve-harness SHA gate

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { verifySqlEquivalence } from '../../packages/core/dist/index.js';
import { FireworksNexusClient, repairWithCegis } from '../../packages/nexus/dist/index.js';

const GRADER_SEED = 99991;
const GRADER_UNIVERSES = 250;
const GRADER_BUDGET_MS = 10000;
const CEGIS_SEED = 1337;
const CEGIS_UNIVERSES = 160;
const CEGIS_MAX_ROUNDS = 3;

function parseArgs(argv) {
  const args = {
    flow: 'evals/cegis-repair',
    variant: 'baseline',
    reps: 1,
    concurrency: 3,
    timeoutS: 120,
    model: '',
    mode: 'live', // live | oracle | null
    limit: 0,
    ids: '',
    approveHarness: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--flow') args.flow = next();
    else if (k === '--variant') args.variant = next();
    else if (k === '--reps') args.reps = Number(next());
    else if (k === '--concurrency') args.concurrency = Number(next());
    else if (k === '--timeout-s') args.timeoutS = Number(next());
    else if (k === '--model') args.model = next();
    else if (k === '--mode') args.mode = next();
    else if (k === '--limit') args.limit = Number(next());
    else if (k === '--ids') args.ids = next();
    else if (k === '--approve-harness') args.approveHarness = true;
  }
  return args;
}

function normSql(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function computeHarnessSha(flowDir, state) {
  const paths = new Set([resolve(process.argv[1])]);
  for (const rel of state.harness_paths ?? []) {
    paths.add(resolve(rel));
  }
  const h = createHash('sha256');
  for (const p of [...paths].sort()) {
    h.update(p);
    h.update('\0');
    h.update(existsSync(p) ? readFileSync(p) : 'MISSING');
    h.update('\0');
  }
  return h.digest('hex');
}

function isInfraError(errList) {
  const joined = (errList ?? []).join(' ').toLowerCase();
  return (
    joined.includes('http 429') ||
    joined.includes('http 5') ||
    joined.includes('timed out') ||
    joined.includes('fetch failed') ||
    joined.includes('econnreset') ||
    joined.includes('etimedout') ||
    joined.includes('failed before a response')
  );
}

function loadCompletedKeys(resultsPath) {
  const seen = new Set();
  if (!existsSync(resultsPath)) return seen;
  for (const line of readFileSync(resultsPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      seen.add(`${row.prompt_id}::${row.rep}`);
    } catch {
      // ignore partial trailing line
    }
  }
  return seen;
}

async function runWithTimeout(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`WALL_TIMEOUT_${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function independentGrade(c, candidateSql, expectedDivergent, cegisResult) {
  if (!expectedDivergent) {
    const ok = cegisResult.status === 'ALREADY_EQUIVALENT' && cegisResult.nexus.totalCalls === 0;
    return {
      grade: {
        strict_repair: ok ? 1 : 0,
        any_verified: cegisResult.status === 'ALREADY_EQUIVALENT' ? 1 : 0,
        round1_pass: ok ? 1 : 0,
        distinct_sql: 1,
      },
      explanation: {
        strict_repair: ok
          ? 'Correctly detected already-equivalent pair with 0 LLM calls.'
          : `Expected ALREADY_EQUIVALENT with 0 calls, got ${cegisResult.status} (${cegisResult.nexus.totalCalls} calls).`,
      },
      independentVerdict: 'N/A_EQUIV_GUARD',
    };
  }

  if (!candidateSql || cegisResult.status !== 'REPAIRED_AND_VERIFIED') {
    return {
      grade: {
        strict_repair: 0,
        any_verified: 0,
        round1_pass: 0,
        distinct_sql: 0,
      },
      explanation: {
        strict_repair: `Repair failed (${cegisResult.status}): ${(cegisResult.errors ?? []).join(' | ') || 'no verified candidate'}`,
      },
      independentVerdict: 'NOT_REPAIRED',
    };
  }

  const distinct = normSql(candidateSql) !== normSql(c.originalSql);
  const indep = await verifySqlEquivalence({
    schemaDDL: c.schemaDDL,
    originalSql: c.originalSql,
    rewriteSql: candidateSql,
    sqlitePath: c.sqlitePath,
    maxUniverses: GRADER_UNIVERSES,
    seed: GRADER_SEED,
    budgetMs: GRADER_BUDGET_MS,
  });
  const indepOk = indep.verdict === 'EQUIVALENT_BOUNDED';
  const strict = indepOk && distinct ? 1 : 0;
  const anyVer = indepOk ? 1 : 0;
  const r1 = strict === 1 && (cegisResult.rounds?.length ?? 0) <= 1 ? 1 : 0;

  let reason = '';
  if (strict === 1) {
    reason = `Passed independent DuckDB verification (seed=${GRADER_SEED}, ${indep.totalUniversesTested ?? indep.universesRun ?? GRADER_UNIVERSES} universes), distinct SQL, in ${cegisResult.rounds.length} round(s).`;
  } else if (!indepOk) {
    reason = `CEGIS accepted candidate but FAILED independent verifier (${indep.verdict}, cat=${indep.firstDivergence?.diff.category ?? 'n/a'}).`;
  } else {
    reason = 'Verified equivalent but copied originalSql verbatim (not structurally distinct).';
  }

  return {
    grade: {
      strict_repair: strict,
      any_verified: anyVer,
      round1_pass: r1,
      distinct_sql: distinct ? 1 : 0,
    },
    explanation: { strict_repair: reason },
    independentVerdict: indep.verdict,
  };
}

function buildTrace(c, cegisResult, gradeOut) {
  const turns = [
    {
      role: 'user',
      content:
        `Case: ${c.id} (${c.tags.join(', ')})\n\n` +
        `-- Schema\n${c.schemaDDL.trim()}\n\n` +
        `-- Original SQL\n${c.originalSql.trim()}\n\n` +
        `-- Broken Rewrite SQL\n${c.rewriteSql.trim()}`,
    },
  ];
  if (cegisResult.initialReport?.firstDivergence) {
    const w = cegisResult.initialReport.firstDivergence;
    turns.push({
      role: 'tool_result',
      name: 'initial_duckdb_witness',
      content: JSON.stringify(
        {
          category: w.diff.category,
          minimalRows: w.minimalRows,
          tables: w.witness.tables,
          onlyInOriginal: w.diff.onlyInOriginal,
          onlyInRewrite: w.diff.onlyInRewrite,
        },
        null,
        2,
      ),
    });
  }
  for (const r of cegisResult.rounds ?? []) {
    turns.push({
      role: 'assistant',
      content: JSON.stringify(
        {
          round: r.round,
          model: r.nexus?.model,
          latencyMs: r.nexus ? Math.round(r.nexus.latencyMs) : 0,
          rootCauseSummary: r.rootCauseSummary,
          accepted: r.acceptedCandidateLabel,
          candidates: r.candidates.map((cand) => ({
            label: cand.label,
            strategy: cand.strategy,
            sql: cand.sql,
            safetyOk: cand.safetyOk,
            passedWitnesses: cand.passedWitnesses,
            witnessFailure: cand.witnessFailure,
            verified: cand.verified,
            verdict: cand.verdict,
            distinct: cand.structurallyDistinctFromOriginal,
            divergenceCat: cand.report?.firstDivergence?.diff.category ?? null,
          })),
        },
        null,
        2,
      ),
    });
  }
  turns.push({
    role: 'tool_result',
    name: 'independent_grader',
    content: JSON.stringify(
      {
        status: cegisResult.status,
        repairedSql: cegisResult.repairedSql,
        errors: cegisResult.errors,
        independentVerdict: gradeOut.independentVerdict,
        grade: gradeOut.grade,
        explanation: gradeOut.explanation,
        nexus: cegisResult.nexus,
      },
      null,
      2,
    ),
  });
  return turns;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const flowDir = resolve(args.flow);
  const statePath = join(flowDir, '_state.json');
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};

  if (args.approveHarness) {
    const sha = computeHarnessSha(flowDir, state);
    state.harness_sha = sha;
    writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
    console.log(`Approved harness_sha=${sha}`);
    return;
  }

  if (args.mode === 'live' && state.harness_sha) {
    const cur = computeHarnessSha(flowDir, state);
    if (cur !== state.harness_sha) {
      console.error(`Harness SHA mismatch (expected ${state.harness_sha}, got ${cur}). Re-run with --approve-harness.`);
      process.exit(2);
    }
  }

  let cases = JSON.parse(readFileSync(join(flowDir, 'cases.json'), 'utf8'));
  const oracleMap =
    args.mode === 'oracle'
      ? JSON.parse(readFileSync(join(flowDir, 'oracle_ref.json'), 'utf8'))
      : null;

  if (args.ids) {
    const wanted = new Set(args.ids.split(',').map((s) => s.trim()).filter(Boolean));
    cases = cases.filter((c) => wanted.has(c.id));
  }
  if (args.limit > 0) {
    cases = cases.slice(0, args.limit);
  }

  const variantDir = join(flowDir, args.variant);
  const tracesDir = join(variantDir, 'traces');
  mkdirSync(tracesDir, { recursive: true });
  const resultsPath = join(variantDir, 'results.jsonl');
  const errorsPath = join(variantDir, 'errors.jsonl');
  const completed = loadCompletedKeys(resultsPath);

  const tasks = [];
  for (const c of cases) {
    for (let rep = 0; rep < args.reps; rep += 1) {
      if (!completed.has(`${c.id}::${rep}`)) {
        tasks.push({ c, rep });
      }
    }
  }

  console.log(
    `Scope: flow=${args.flow} variant=${args.variant} mode=${args.mode} cases=${cases.length} reps=${args.reps} pending=${tasks.length} concurrency=${args.concurrency} model=${args.model || 'env(auto)'}`,
  );

  let doneCount = 0;
  let errorCount = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < tasks.length) {
      const idx = cursor++;
      const { c, rep } = tasks[idx];
      const t0 = performance.now();
      try {
        let cegisResult;
        if (args.mode === 'oracle') {
          const sql = oracleMap[c.id];
          cegisResult = {
            status: c.expectedDivergent ? 'REPAIRED_AND_VERIFIED' : 'ALREADY_EQUIVALENT',
            repairedSql: sql,
            rounds: c.expectedDivergent ? [{ round: 1, rootCauseSummary: 'oracle', candidates: [], nexus: null, acceptedCandidateLabel: 'oracle', newWitnessIndex: null }] : [],
            errors: [],
            nexus: { totalCalls: 0, totalLatencyMs: 0, avgTokensPerSecond: 0, totalPromptTokens: 0, totalCompletionTokens: 0, totalReasoningTokens: 0, totalCachedTokens: 0, totalCostUsd: 0, modelsUsed: ['oracle'] },
            initialReport: null,
          };
        } else if (args.mode === 'null') {
          cegisResult = {
            status: c.expectedDivergent ? 'REPAIR_FAILED' : 'REPAIR_FAILED',
            repairedSql: c.rewriteSql,
            rounds: [],
            errors: ['null baseline'],
            nexus: { totalCalls: 0, totalLatencyMs: 0, avgTokensPerSecond: 0, totalPromptTokens: 0, totalCompletionTokens: 0, totalReasoningTokens: 0, totalCachedTokens: 0, totalCostUsd: 0, modelsUsed: ['null'] },
            initialReport: null,
          };
        } else {
          const client = new FireworksNexusClient(args.model ? { model: args.model } : {});
          cegisResult = await runWithTimeout(
            repairWithCegis(
              {
                schemaDDL: c.schemaDDL,
                originalSql: c.originalSql,
                rewriteSql: c.rewriteSql,
                sqlitePath: c.sqlitePath,
                maxUniverses: CEGIS_UNIVERSES,
                seed: CEGIS_SEED,
                maxRounds: CEGIS_MAX_ROUNDS,
              },
              { client },
            ),
            args.timeoutS * 1000,
          );
        }

        if (args.mode === 'live' && cegisResult.status === 'REPAIR_FAILED' && isInfraError(cegisResult.errors)) {
          errorCount += 1;
          appendFileSync(
            errorsPath,
            JSON.stringify({
              prompt_id: c.id,
              rep,
              failure_class: 'api_error',
              error: cegisResult.errors.join(' | '),
              model: cegisResult.nexus.modelsUsed.join(',') || args.model || 'auto',
              usage: {
                input_tokens: cegisResult.nexus.totalPromptTokens,
                output_tokens: cegisResult.nexus.totalCompletionTokens,
                cache_read_input_tokens: cegisResult.nexus.totalCachedTokens,
              },
              cost_usd: cegisResult.nexus.totalCostUsd,
              ts: new Date().toISOString(),
            }) + '\n',
          );
          continue;
        }

        const gradeOut = await independentGrade(
          c,
          cegisResult.repairedSql,
          c.expectedDivergent,
          cegisResult,
        );
        const wallS = (performance.now() - t0) / 1000;
        const trace = buildTrace(c, cegisResult, gradeOut);
        writeFileSync(join(tracesDir, `${c.id}_rep${rep}.json`), JSON.stringify(trace, null, 2) + '\n');

        const row = {
          prompt_id: c.id,
          rep,
          prompt: `${c.tags.join('/')} | ${c.rewriteSql.replace(/\s+/g, ' ').slice(0, 140)}`,
          tags: c.tags,
          status: 'ok',
          stop_reason: cegisResult.status,
          grade: gradeOut.grade,
          explanation: gradeOut.explanation,
          model: cegisResult.nexus.modelsUsed.join(',') || (c.expectedDivergent ? 'unknown' : 'none'),
          latency_s: Number((cegisResult.nexus.totalLatencyMs / 1000).toFixed(3)),
          wall_s: Number(wallS.toFixed(3)),
          tool_calls: cegisResult.nexus.totalCalls,
          cost_usd: Number(cegisResult.nexus.totalCostUsd.toFixed(6)),
          usage: {
            input_tokens: cegisResult.nexus.totalPromptTokens,
            output_tokens: cegisResult.nexus.totalCompletionTokens,
            cache_read_input_tokens: cegisResult.nexus.totalCachedTokens,
            reasoning_tokens: cegisResult.nexus.totalReasoningTokens,
          },
          meta: {
            rounds: cegisResult.rounds.length,
            tokens_per_sec: Number(cegisResult.nexus.avgTokensPerSecond.toFixed(1)),
            independent_verdict: gradeOut.independentVerdict,
            errors: cegisResult.errors,
          },
        };
        appendFileSync(resultsPath, JSON.stringify(row) + '\n');
        doneCount += 1;
        if (doneCount % 5 === 0 || doneCount === tasks.length) {
          const line = `${doneCount}/${tasks.length} done (${errorCount} errors) | last=${c.id} strict=${gradeOut.grade.strict_repair} r=${cegisResult.rounds.length} $${row.cost_usd.toFixed(4)}`;
          console.log(line);
          writeFileSync(join(variantDir, 'progress.txt'), line + '\n');
        }
      } catch (err) {
        errorCount += 1;
        const msg = err instanceof Error ? err.message : String(err);
        appendFileSync(
          errorsPath,
          JSON.stringify({
            prompt_id: c.id,
            rep,
            failure_class: msg.includes('WALL_TIMEOUT') ? 'timeout' : 'harness_error',
            error: msg,
            ts: new Date().toISOString(),
          }) + '\n',
        );
      }
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, args.concurrency) }, () => worker()));
  console.log(`FINISHED variant=${args.variant}: done=${doneCount} errors=${errorCount}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
