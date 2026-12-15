#!/usr/bin/env node
/**
 * RewriteWitness CLI.
 *
 *   rw presets
 *   rw verify  --preset <id> | --schema <file> --orig <file> --rewrite <file>
 *              [--sqlite <file>] [--universes <n>] [--seed <n>] [--json]
 *              [--emit-witness <path>]
 *   rw repair  --preset <id> | --schema/--orig/--rewrite ... [--rounds <n>] [--json]
 *   rw optimize --preset <id> | --schema/--orig ... [--rounds <n>] [--json]
 *
 * Exit codes: 0 = equivalent / repaired / proven, 1 = divergent / not repaired,
 * 2 = error, unsupported, or unsafe input.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PRESETS,
  getPreset,
  verifySqlEquivalence,
  type BenchmarkResult,
  type PresetCase,
  type TableRow,
  type UniverseDivergence,
  type VerificationReport,
  type VerificationRequest,
} from '@rewritewitness/core';
import {
  FireworksNexusClient,
  isNexusConfigured,
  optimizeAndProve,
  repairWithCegis,
  type CegisProgressEvent,
  type CegisRepairResult,
  type OptimizeProveResult,
} from '@rewritewitness/nexus';

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface ParsedArgs {
  flags: Set<string>;
  values: Map<string, string>;
  positionals: string[];
}

function parseArgs(tokens: readonly string[]): ParsedArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const positionals: string[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;

    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }

    const equals = token.indexOf('=');
    if (equals !== -1) {
      values.set(token.slice(2, equals), token.slice(equals + 1));
      continue;
    }

    const key = token.slice(2);
    const next = tokens[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      values.set(key, next);
      index += 1;
    } else {
      flags.add(key);
    }
  }

  return { flags, values, positionals };
}

function stringValue(args: ParsedArgs, key: string): string | undefined {
  return args.values.get(key);
}

function numberValue(args: ParsedArgs, key: string): number | undefined {
  const raw = args.values.get(key);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`--${key} must be a number; got "${raw}".`);
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

const WIDTH = 78;

function heading(title: string): void {
  console.log('');
  console.log('═'.repeat(WIDTH));
  console.log(` ${title}`);
  console.log('═'.repeat(WIDTH));
}

function subheading(title: string): void {
  console.log('');
  console.log(`── ${title} ${'─'.repeat(Math.max(0, WIDTH - title.length - 4))}`);
}

function wrap(text: string, indent = '  ', width = WIDTH - 2): string {
  const words = text.split(/\s+/).filter((word) => word.length > 0);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    if (line.length === 0) {
      line = word;
    } else if (line.length + 1 + word.length <= width) {
      line += ` ${word}`;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines.map((entry) => `${indent}${entry}`).join('\n');
}

function formatCell(value: unknown, max = 28): string {
  const text =
    value === null
      ? 'NULL'
      : typeof value === 'string'
        ? value
        : JSON.stringify(value) ?? String(value);
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function printTable(columns: readonly string[], rows: readonly TableRow[]): void {
  if (rows.length === 0) {
    console.log('  (no rows)');
    return;
  }
  const widths = columns.map((column) => {
    const cellWidths = rows.map((row) => formatCell(row[column]).length);
    return Math.max(column.length, ...cellWidths);
  });
  const renderRow = (cells: readonly string[]): string =>
    `  ${cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ')}`;
  console.log(renderRow(columns.map((column) => column)));
  console.log(`  ${widths.map((width) => '─'.repeat(width)).join('  ')}`);
  for (const row of rows) {
    console.log(renderRow(columns.map((column) => formatCell(row[column]))));
  }
}

function printBenchmark(benchmark: BenchmarkResult | null): void {
  if (benchmark === null) return;
  subheading('Benchmark (real dataset, median)');
  console.log(`  Original: ${benchmark.origMs.toFixed(2)} ms  (${benchmark.originalRows} rows)`);
  console.log(`  Rewrite:  ${benchmark.rewriteMs.toFixed(2)} ms  (${benchmark.rewriteRows} rows)`);
  console.log(`  Speedup:  ${benchmark.speedup.toFixed(2)}x over ${benchmark.runs} run(s)`);
}

function printWitness(divergence: UniverseDivergence): void {
  subheading(
    `Minimized witness — ${divergence.diff.category} (${divergence.minimalRows} row(s), from ${divergence.originalRowsBeforeMinimize}, ${divergence.minimizationIterations} ddmin iterations)`,
  );
  for (const [tableName, rows] of Object.entries(divergence.witness.tables)) {
    console.log(`\n  Table ${tableName}:`);
    const columns = rows.length > 0 ? Object.keys(rows[0] ?? {}) : [];
    printTable(columns, rows);
  }

  const diff = divergence.diff;
  console.log('');
  console.log(
    `  Original output: ${diff.origRowCount} row(s); rewrite output: ${diff.rewriteRowCount} row(s).`,
  );

  if (diff.onlyInOriginal.length > 0) {
    console.log('\n  Rows only in the ORIGINAL output (dropped/changed by the rewrite):');
    const columns = Object.keys(diff.onlyInOriginal[0] ?? {});
    printTable(columns, diff.onlyInOriginal);
  }
  if (diff.onlyInRewrite.length > 0) {
    console.log('\n  Rows only in the REWRITE output (added/changed by the rewrite):');
    const columns = Object.keys(diff.onlyInRewrite[0] ?? {});
    printTable(columns, diff.onlyInRewrite);
  }
  if (diff.countMismatches > 0) {
    console.log(`\n  Row multiplicities differ for ${diff.countMismatches} key(s).`);
  }
  if (divergence.originalError !== null) {
    console.log(`\n  Original error: ${divergence.originalError}`);
  }
  if (divergence.rewriteError !== null) {
    console.log(`\n  Rewrite error: ${divergence.rewriteError}`);
  }
}

function printVerificationReport(report: VerificationReport): void {
  heading('RewriteWitness — Verification Report');

  console.log(`  Verdict:     ${report.verdict}`);
  console.log(`  Category:    ${report.category}`);
  console.log(
    `  Universes:   ${report.universesRun} / ${report.universesRequested} checked`,
  );
  console.log(`  Divergences: ${report.divergences}`);
  console.log(`  Seed:        ${report.seed}`);
  console.log(`  Elapsed:     ${report.elapsedMs.toFixed(0)} ms`);
  if (report.realDataset !== null) {
    console.log(
      `  Real data:   ${report.realDataset.available ? report.realDataset.path : 'unavailable'} — equivalent: ${report.realDataset.equivalent}`,
    );
  }

  console.log('');
  console.log(wrap(report.scopeSummary));

  if (report.firstDivergence !== null) {
    printWitness(report.firstDivergence);
  }

  printBenchmark(report.benchmark);

  if (report.errors.length > 0) {
    subheading('Errors');
    for (const error of report.errors) console.log(wrap(error));
  }
  if (report.warnings.length > 0) {
    subheading('Warnings');
    for (const warning of report.warnings) console.log(wrap(warning));
  }

  subheading('Limitations (this is bounded evidence, not a universal proof)');
  for (const limitation of report.limitations) console.log(wrap(limitation));
  console.log('');
}

// ---------------------------------------------------------------------------
// Input resolution
// ---------------------------------------------------------------------------

function findUp(relativePath: string): string | undefined {
  const candidates = [process.cwd(), dirname(fileURLToPath(import.meta.url))];
  for (const start of candidates) {
    let dir = start;
    for (;;) {
      const candidate = join(dir, relativePath);
      if (existsSync(candidate)) return candidate;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return undefined;
}

function resolveSqlitePath(path: string | null | undefined): string | undefined {
  if (path === null || path === undefined || path.length === 0) return undefined;
  if (isAbsolute(path)) return path;
  const resolved = resolve(process.cwd(), path);
  if (existsSync(resolved)) return resolved;
  return findUp(path) ?? resolved;
}

function readRequiredFile(args: ParsedArgs, key: string): string {
  const path = stringValue(args, key);
  if (path === undefined) {
    throw new Error(`Missing required --${key} <file>.`);
  }
  const resolved = isAbsolute(path) ? path : resolve(process.cwd(), path);
  if (!existsSync(resolved)) {
    throw new Error(`File for --${key} not found: ${resolved}`);
  }
  return readFileSync(resolved, 'utf8');
}

interface SqlInputs {
  schemaDDL: string;
  originalSql: string;
  rewriteSql: string;
  sqlitePath: string | undefined;
  source: string;
}

function resolveSqlInputs(args: ParsedArgs): SqlInputs {
  const presetId = stringValue(args, 'preset');
  if (presetId !== undefined) {
    const preset: PresetCase = getPreset(presetId);
    return {
      schemaDDL: preset.schemaDDL,
      originalSql: preset.originalSql,
      rewriteSql: preset.rewriteSql,
      sqlitePath: resolveSqlitePath(
        stringValue(args, 'sqlite') ?? preset.sqlitePath,
      ),
      source: `preset "${preset.id}"`,
    };
  }

  const sqliteOverride = stringValue(args, 'sqlite');
  return {
    schemaDDL: readRequiredFile(args, 'schema'),
    originalSql: readRequiredFile(args, 'orig'),
    rewriteSql: readRequiredFile(args, 'rewrite'),
    sqlitePath: resolveSqlitePath(sqliteOverride),
    source: 'files',
  };
}

function requireNexusClient(): FireworksNexusClient {
  if (!isNexusConfigured()) {
    throw new Error(
      'Fireworks Nexus is not configured. Set FIREWORKS_API_KEY (and optionally FIREWORKS_BASE_URL / FIREWORKS_MODEL / NEXUS_PROVIDERS) in the environment or .env.local.',
    );
  }
  return new FireworksNexusClient();
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function commandPresets(): number {
  heading('RewriteWitness — Curated Presets');
  const widths = { id: 0, mode: 0, dataset: 0 };
  const rows = PRESETS.map((preset) => {
    const dataset =
      preset.sqlitePath === null ? 'synthetic universes' : preset.sqlitePath;
    widths.id = Math.max(widths.id, preset.id.length);
    widths.mode = Math.max(widths.mode, preset.mode.length);
    widths.dataset = Math.max(widths.dataset, dataset.length);
    return { preset, dataset };
  });

  console.log(
    `  ${'ID'.padEnd(widths.id)}  ${'MODE'.padEnd(widths.mode)}  ${'DATASET'.padEnd(widths.dataset)}  EXPECTED`,
  );
  console.log(
    `  ${'─'.repeat(widths.id)}  ${'─'.repeat(widths.mode)}  ${'─'.repeat(widths.dataset)}  ${'─'.repeat(12)}`,
  );
  for (const { preset, dataset } of rows) {
    const expected = preset.expectedDivergent ? preset.expectedCategory : 'EQUIVALENT';
    console.log(
      `  ${preset.id.padEnd(widths.id)}  ${preset.mode.padEnd(widths.mode)}  ${dataset.padEnd(widths.dataset)}  ${expected}`,
    );
  }

  for (const preset of PRESETS) {
    console.log('');
    console.log(`  ${preset.title}`);
    console.log(wrap(preset.description, '    '));
  }
  console.log('');
  return 0;
}

async function commandVerify(args: ParsedArgs): Promise<number> {
  const inputs = resolveSqlInputs(args);
  const request: VerificationRequest = {
    schemaDDL: inputs.schemaDDL,
    originalSql: inputs.originalSql,
    rewriteSql: inputs.rewriteSql,
    sqlitePath: inputs.sqlitePath,
    maxUniverses: numberValue(args, 'universes'),
    seed: numberValue(args, 'seed'),
    mode: 'verify',
  };

  const report = await verifySqlEquivalence(request);

  if (args.flags.has('json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printVerificationReport(report);
  }

  const emitPath = stringValue(args, 'emit-witness');
  if (emitPath !== undefined) {
    const target = isAbsolute(emitPath) ? emitPath : resolve(process.cwd(), emitPath);
    const body =
      report.witnessSql ??
      (report.firstDivergence !== null
        ? JSON.stringify(report.firstDivergence, null, 2)
        : '');
    if (body.length === 0) {
      console.error('No witness was produced; nothing written.');
    } else {
      writeFileSync(target, body, 'utf8');
      if (!args.flags.has('json')) {
        console.log(`Witness written to ${target}`);
      }
    }
  }

  if (report.verdict === 'EQUIVALENT_BOUNDED') return 0;
  if (report.verdict === 'DIVERGENT') return 1;
  return 2;
}

function printProgressEvent(event: CegisProgressEvent): void {
  switch (event.type) {
    case 'round_start':
      console.log(
        `\n▸ Round ${event.round ?? '?'}/${event.totalRounds ?? '?'} — ${event.witnessesKnown ?? 0} witness(es) accumulated`,
      );
      break;
    case 'nexus_response': {
      const telemetry = event.telemetry;
      if (telemetry !== undefined) {
        console.log(
          `  ◆ Nexus routed to ${telemetry.model} — ${telemetry.latencyMs.toFixed(0)} ms, ` +
            `${telemetry.tokensPerSecond.toFixed(1)} tok/s, ` +
            `${telemetry.promptTokens}+${telemetry.completionTokens} tokens, ` +
            `$${telemetry.costUsd.toFixed(6)}`,
        );
      }
      if (event.rootCauseSummary !== undefined) {
        console.log(wrap(`Root cause: ${event.rootCauseSummary}`, '    '));
      }
      break;
    }
    case 'candidate_verified': {
      const candidate = event.candidate;
      if (candidate !== undefined) {
        const mark = candidate.verified ? '✓' : '✗';
        console.log(`  ${mark} ${candidate.label}: ${candidate.detail ?? candidate.verdict ?? ''}`);
      }
      break;
    }
    case 'round_complete':
      console.log(
        event.accepted === true
          ? '  ✓ Round accepted a verified equivalent repair.'
          : `  ↻ Round produced no verified repair; ${event.witnessesKnown ?? 0} witness(es) now accumulated.`,
      );
      break;
    case 'error':
      console.error(`  ✗ ${event.message ?? 'unknown error'}`);
      break;
    case 'done':
      break;
    default:
      break;
  }
}

function printAggregateTelemetry(result: {
  nexus: {
    totalCalls: number;
    totalLatencyMs: number;
    avgTokensPerSecond: number;
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalCostUsd: number;
    modelsUsed: string[];
  };
}): void {
  subheading('Nexus telemetry (measured)');
  console.log(`  Calls:        ${result.nexus.totalCalls}`);
  console.log(`  Latency:      ${result.nexus.totalLatencyMs.toFixed(0)} ms total`);
  console.log(`  Throughput:   ${result.nexus.avgTokensPerSecond.toFixed(1)} tok/s average`);
  console.log(
    `  Tokens:       ${result.nexus.totalPromptTokens} prompt + ${result.nexus.totalCompletionTokens} completion`,
  );
  console.log(`  Cost:         $${result.nexus.totalCostUsd.toFixed(6)}`);
  console.log(
    `  Models used:  ${result.nexus.modelsUsed.length > 0 ? result.nexus.modelsUsed.join(', ') : '(none)'}`,
  );
}

function printCegisResult(result: CegisRepairResult): void {
  heading('RewriteWitness — CEGIS Repair Result');
  console.log(`  Status:  ${result.status}`);
  if (result.initialReport !== null) {
    console.log(
      `  Initial: ${result.initialReport.verdict} (${result.initialReport.category}, ${result.initialReport.universesRun} universes)`,
    );
  }
  console.log(`  Rounds:  ${result.rounds.length}`);
  console.log(`  Witnesses accumulated: ${result.witnesses.length}`);

  for (const round of result.rounds) {
    subheading(`Round ${round.round}${round.nexus ? ` — ${round.nexus.model}` : ''}`);
    if (round.rootCauseSummary.length > 0) {
      console.log(wrap(`Root cause: ${round.rootCauseSummary}`));
    }
    for (const candidate of round.candidates) {
      const mark = candidate.verified ? '✓' : '✗';
      const reason = !candidate.safetyOk
        ? `unsafe: ${candidate.safetyErrors.join(' ')}`
        : candidate.witnessFailure !== null
          ? candidate.witnessFailure
          : `verdict: ${candidate.verdict ?? 'unknown'}`;
      console.log(`  ${mark} [${candidate.label}] ${reason}`);
    }
    if (round.acceptedCandidateLabel !== null) {
      console.log(`  → Accepted "${round.acceptedCandidateLabel}".`);
    } else if (round.newWitnessIndex !== null) {
      console.log(
        `  → Captured new minimized witness W_${round.newWitnessIndex + 1} (${result.witnesses[round.newWitnessIndex]?.diff.category ?? 'unknown'}).`,
      );
    }
  }

  if (result.repairedSql !== null) {
    subheading('Verified equivalent repair');
    console.log(result.repairedSql);
    if (result.finalReport !== null) {
      console.log('');
      console.log(
        `  Verified: ${result.finalReport.verdict} — ${result.finalReport.divergences} divergence(s) over ${result.finalReport.universesRun}/${result.finalReport.universesRequested} universes.`,
      );
      if (result.finalReport.realDataset?.available === true) {
        console.log(`  Real dataset equivalent: ${result.finalReport.realDataset.equivalent}`);
      }
    }
  }

  if (result.errors.length > 0) {
    subheading('Errors');
    for (const error of result.errors) console.log(wrap(error));
  }

  printAggregateTelemetry(result);
  console.log('');
}

async function commandRepair(args: ParsedArgs): Promise<number> {
  const inputs = resolveSqlInputs(args);
  const client = requireNexusClient();
  const json = args.flags.has('json');

  const result = await repairWithCegisWrapper(inputs, args, client, json);

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printCegisResult(result);
  }

  if (result.status === 'REPAIRED_AND_VERIFIED' || result.status === 'ALREADY_EQUIVALENT') {
    return 0;
  }
  if (result.status === 'REPAIR_FAILED') return 1;
  return 2;
}

async function repairWithCegisWrapper(
  inputs: SqlInputs,
  args: ParsedArgs,
  client: FireworksNexusClient,
  quiet: boolean,
): Promise<CegisRepairResult> {
  if (!quiet) {
    heading('RewriteWitness — Live CEGIS Repair via Fireworks Nexus');
    console.log(`  Source: ${inputs.source}`);
    if (inputs.sqlitePath !== undefined) {
      console.log(`  Real dataset: ${inputs.sqlitePath}`);
    }
  }
  return repairWithCegis(
    {
      schemaDDL: inputs.schemaDDL,
      originalSql: inputs.originalSql,
      rewriteSql: inputs.rewriteSql,
      sqlitePath: inputs.sqlitePath,
      maxUniverses: numberValue(args, 'universes'),
      seed: numberValue(args, 'seed'),
      maxRounds: numberValue(args, 'rounds'),
    },
    {
      client,
      onProgress: quiet ? undefined : printProgressEvent,
    },
  );
}

function printOptimizeResult(result: OptimizeProveResult): void {
  heading('RewriteWitness — Optimize & Prove Result');
  console.log(`  Status: ${result.status}`);
  if (result.rootCauseSummary.length > 0) {
    console.log(wrap(`Optimization rationale: ${result.rootCauseSummary}`));
  }
  console.log(`  Candidates: ${result.candidates.length}`);

  for (const candidate of result.candidates) {
    subheading(`Candidate "${candidate.label}"`);
    if (candidate.strategy.length > 0) {
      console.log(wrap(`Strategy: ${candidate.strategy}`));
    }
    if (!candidate.safetyOk) {
      console.log(wrap(`  Unsafe: ${candidate.safetyErrors.join(' ')}`));
      continue;
    }
    if (candidate.finalReport !== null) {
      console.log(
        `  Verification: ${candidate.finalReport.verdict} — ${candidate.finalReport.divergences} divergence(s) over ${candidate.finalReport.universesRun} universes.`,
      );
    } else if (candidate.report !== null) {
      console.log(`  Verification: ${candidate.report.verdict} (${candidate.report.category}).`);
    }
    if (candidate.repaired) {
      console.log('  Caught a divergence and repaired it through CEGIS.');
    }
    if (candidate.speedup !== null) {
      console.log(`  Speedup: ${candidate.speedup.toFixed(2)}x`);
    }
    if (candidate.cegis !== null) {
      console.log(
        `  CEGIS trace: ${candidate.cegis.rounds.length} round(s), ${candidate.cegis.witnesses.length} witness(es), status ${candidate.cegis.status}.`,
      );
    }
    if (candidate.finalSql !== null) {
      console.log('');
      console.log(candidate.finalSql);
    }
  }

  if (result.benchmark !== null) {
    subheading('Best verified benchmark (real dataset, median)');
    console.log(`  Original: ${result.benchmark.origMs.toFixed(2)} ms`);
    console.log(`  Rewrite:  ${result.benchmark.rewriteMs.toFixed(2)} ms`);
    console.log(`  Speedup:  ${result.benchmark.speedup.toFixed(2)}x over ${result.benchmark.runs} run(s)`);
  }

  if (result.errors.length > 0) {
    subheading('Notes / errors');
    for (const error of result.errors) console.log(wrap(error));
  }

  printAggregateTelemetry(result);
  console.log('');
}

async function commandOptimize(args: ParsedArgs): Promise<number> {
  const presetId = stringValue(args, 'preset');
  let schemaDDL: string;
  let originalSql: string;
  let sqlitePath: string | undefined;
  let source: string;

  if (presetId !== undefined) {
    const preset = getPreset(presetId);
    schemaDDL = preset.schemaDDL;
    originalSql = preset.originalSql;
    sqlitePath = resolveSqlitePath(
      stringValue(args, 'sqlite') ?? preset.sqlitePath,
    );
    source = `preset "${preset.id}"`;
  } else {
    schemaDDL = readRequiredFile(args, 'schema');
    originalSql = readRequiredFile(args, 'orig');
    sqlitePath = resolveSqlitePath(stringValue(args, 'sqlite'));
    source = 'files';
  }

  const client = requireNexusClient();
  const json = args.flags.has('json');

  if (!json) {
    heading('RewriteWitness — Live Optimize & Prove via Fireworks Nexus');
    console.log(`  Source: ${source}`);
    if (sqlitePath !== undefined) console.log(`  Real dataset: ${sqlitePath}`);
  }

  const result = await optimizeAndProve(
    {
      schemaDDL,
      originalSql,
      sqlitePath,
      maxUniverses: numberValue(args, 'universes'),
      seed: numberValue(args, 'seed'),
      maxRounds: numberValue(args, 'rounds'),
    },
    {
      client,
      onProgress: json ? undefined : printProgressEvent,
    },
  );

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printOptimizeResult(result);
  }

  if (result.status === 'OPTIMIZED_AND_PROVEN') return 0;
  if (result.status === 'NO_VERIFIED_IMPROVEMENT') return 1;
  return 2;
}

function usage(): void {
  heading('RewriteWitness — Counterexample-Guided SQL Rewrite Prover');
  console.log(`
  Usage: rw <command> [options]

  Commands:
    presets                       List the 7 curated presets
    verify   --preset <id>        Prove bounded equivalence with DuckDB
             --schema <file> --orig <file> --rewrite <file>
             [--sqlite <file>] [--universes <n>] [--seed <n>] [--json]
             [--emit-witness <path>]
    repair   --preset <id> | files [--rounds <n>] [--json]
                                  Live Fireworks Nexus CEGIS repair
    optimize --preset <id> | files [--rounds <n>] [--json]
                                  Live Fireworks Nexus Optimize & Prove

  Exit codes: 0 equivalent/repaired, 1 divergent/not repaired, 2 error/unsafe.
`);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  const args = parseArgs(rest);

  switch (command) {
    case 'presets':
      return commandPresets();
    case 'verify':
      return commandVerify(args);
    case 'repair':
      return commandRepair(args);
    case 'optimize':
      return commandOptimize(args);
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      usage();
      return 0;
    default:
      console.error(`Unknown command "${command}".`);
      usage();
      return 2;
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`\n✗ ${message}`);
    process.exitCode = 2;
  });
