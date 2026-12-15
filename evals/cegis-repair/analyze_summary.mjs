#!/usr/bin/env node
// Recomputes headline metrics, split breakdowns, paired per-case deltas with 95% Wald CIs,
// model routing distribution, perf/cost stats, and error/failure taxonomy from raw JSONL files.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function readJsonl(p) {
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

function mean(arr) {
  return arr.length === 0 ? null : arr.reduce((a, b) => a + b, 0) / arr.length;
}

function ci95(arr) {
  if (arr.length < 2) return { mean: mean(arr), halfWidth: null, n: arr.length };
  const m = mean(arr);
  const v = arr.reduce((acc, x) => acc + (x - m) ** 2, 0) / (arr.length - 1);
  const se = Math.sqrt(v / arr.length);
  return { mean: m, halfWidth: 1.96 * se, n: arr.length };
}

function groupByCase(rows, metricKey) {
  const m = new Map();
  for (const r of rows) {
    if (r.status !== 'ok') continue;
    const val = typeof r.grade === 'object' && r.grade !== null ? r.grade[metricKey] : r.grade;
    if (typeof val !== 'number') continue;
    if (!m.has(r.prompt_id)) m.set(r.prompt_id, []);
    m.get(r.prompt_id).push(val);
  }
  const out = new Map();
  for (const [id, vals] of m) out.set(id, mean(vals));
  return out;
}

const flowDir = resolve(process.argv[2] || 'evals/cegis-repair');
const state = existsSync(join(flowDir, '_state.json'))
  ? JSON.parse(readFileSync(join(flowDir, '_state.json'), 'utf8'))
  : {};
const trainSet = new Set(state.train_ids ?? []);
const testSet = new Set(state.test_ids ?? []);

const variants = readdirSync(flowDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && /^(baseline|v\d+)$/.test(d.name))
  .map((d) => d.name)
  .sort((a, b) => (a === 'baseline' ? -1 : b === 'baseline' ? 1 : Number(a.slice(1)) - Number(b.slice(1))));

const primary = state.metrics?.[0]?.id || 'strict_repair';
const byVariant = {};

for (const v of variants) {
  const rows = readJsonl(join(flowDir, v, 'results.jsonl'));
  const errs = readJsonl(join(flowDir, v, 'errors.jsonl'));
  const caseStrict = groupByCase(rows, primary);
  const caseAny = groupByCase(rows, 'any_verified');
  const caseR1 = groupByCase(rows, 'round1_pass');

  const splitVals = (map, filterSet) =>
    [...map.entries()].filter(([id]) => filterSet.size === 0 || filterSet.has(id)).map(([, x]) => x);

  const allStats = ci95([...caseStrict.values()]);
  const trainStats = ci95(splitVals(caseStrict, trainSet));
  const testStats = ci95(splitVals(caseStrict, testSet));
  const anyAll = ci95([...caseAny.values()]);
  const r1All = ci95([...caseR1.values()]);

  const models = {};
  let sumCost = 0;
  let sumLat = 0;
  let sumCalls = 0;
  let sumOutTok = 0;
  const byTag = {};

  for (const r of rows) {
    models[r.model] = (models[r.model] || 0) + 1;
    sumCost += r.cost_usd || 0;
    sumLat += r.latency_s || 0;
    sumCalls += r.tool_calls || 0;
    sumOutTok += r.usage?.output_tokens || 0;
    const tag = r.tags?.[0] || 'other';
    if (!byTag[tag]) byTag[tag] = [];
    if (typeof r.grade?.[primary] === 'number') byTag[tag].push(r.grade[primary]);
  }
  const errCost = errs.reduce((a, e) => a + (e.cost_usd || 0), 0);

  byVariant[v] = {
    rows: rows.length,
    cases: caseStrict.size,
    errors: errs.length,
    all: allStats,
    train: trainStats,
    test: testStats,
    any_verified: anyAll.mean,
    round1_pass: r1All.mean,
    avg_latency_s: rows.length ? sumLat / rows.length : 0,
    avg_calls: rows.length ? sumCalls / rows.length : 0,
    avg_out_toks: rows.length ? sumOutTok / rows.length : 0,
    total_cost_usd: sumCost + errCost,
    models,
    byTag: Object.fromEntries(Object.entries(byTag).map(([k, vals]) => [k, Number((mean(vals) * 100).toFixed(1))])),
    caseStrict,
  };
}

const fmtPct = (s) =>
  s.mean == null
    ? 'n/a'
    : `${(s.mean * 100).toFixed(1)}%${s.halfWidth != null ? ` (±${(s.halfWidth * 100).toFixed(1)})` : ''} [n=${s.n}]`;

console.log(`=== SUMMARY (${primary}) ===`);
for (const v of variants) {
  const s = byVariant[v];
  console.log(
    `${v.padEnd(8)} | all=${fmtPct(s.all)} | test=${fmtPct(s.test)} | train=${fmtPct(s.train)} | any=${((s.any_verified ?? 0) * 100).toFixed(1)}% | r1=${((s.round1_pass ?? 0) * 100).toFixed(1)}% | calls=${s.avg_calls.toFixed(2)} | lat=${s.avg_latency_s.toFixed(2)}s | out=${s.avg_out_toks.toFixed(0)} | cost=$${s.total_cost_usd.toFixed(4)} | err=${s.errors}`,
  );
  console.log(`         tags: ${JSON.stringify(s.byTag)} | models: ${JSON.stringify(s.models)}`);

  if (v !== 'baseline' && byVariant.baseline) {
    const baseMap = byVariant.baseline.caseStrict;
    const deltasTest = [];
    const deltasTrain = [];
    for (const [id, curVal] of s.caseStrict) {
      if (!baseMap.has(id)) continue;
      const d = curVal - baseMap.get(id);
      if (testSet.has(id)) deltasTest.push(d);
      if (trainSet.has(id)) deltasTrain.push(d);
    }
    const dt = ci95(deltasTest);
    const dtr = ci95(deltasTrain);
    const sigTest = dt.mean != null && dt.halfWidth != null && Math.abs(dt.mean) > dt.halfWidth;
    console.log(
      `         paired vs baseline: TEST ${dt.mean >= 0 ? '+' : ''}${((dt.mean ?? 0) * 100).toFixed(1)}pp (±${((dt.halfWidth ?? 0) * 100).toFixed(1)}, sig=${sigTest}) | TRAIN ${dtr.mean >= 0 ? '+' : ''}${((dtr.mean ?? 0) * 100).toFixed(1)}pp (±${((dtr.halfWidth ?? 0) * 100).toFixed(1)})`,
    );
  }
}
