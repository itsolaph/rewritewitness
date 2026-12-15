/**
 * The RewriteWitness verification pipeline.
 *
 * 1. Fail-closed validation of schema DDL and both read-only queries.
 * 2. Optional real-dataset execution via DuckDB ATTACH ... (READ_ONLY),
 *    including a median benchmark.
 * 3. Adversarial synthetic fuzzing with one reused DuckDB connection.
 * 4. ddmin minimization of the first counterexample into a tiny witness.
 * 5. An honest, explicitly bounded report.
 */

import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  DuckDBInstance,
  type DuckDBConnection,
} from '@duckdb/node-api';
import {
  compareQueryOutputs,
  toTableRows,
  type QueryOutput,
} from './compare.js';
import { generateUniverses } from './fuzzer.js';
import { countRows, minimizeWitness, renderWitnessSql } from './minimizer.js';
import { maskSql, validateReadOnlySql, validateSchemaDDL } from './safety.js';
import {
  escapeSqlString,
  extractSqlLiterals,
  formatSqlIdentifier,
  formatSqlLiteral,
  parseSchemaDDL,
} from './schema.js';
import type {
  BagDiff,
  BenchmarkResult,
  CellValue,
  DivergenceCategory,
  NormalizedSqlType,
  RealDatasetReport,
  SchemaTable,
  UniverseDivergence,
  VerificationReport,
  VerificationRequest,
  WitnessDatabase,
} from './types.js';

const DEFAULT_MAX_UNIVERSES = 200;
const DEFAULT_BUDGET_MS = 8000;
const DEFAULT_SEED = 1337;
const DEFAULT_BENCHMARK_RUNS = 3;
const REAL_SUBSET_LIMIT = 100;

interface RunResult {
  output: QueryOutput | null;
  error: string | null;
}

interface RealDatasetCheck {
  report: RealDatasetReport;
  benchmark: BenchmarkResult | null;
  subset: WitnessDatabase | null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function quote(identifier: string): string {
  return formatSqlIdentifier(identifier);
}

function duckDbType(sqlType: NormalizedSqlType): string {
  switch (sqlType) {
    case 'INT':
      return 'INTEGER';
    case 'DOUBLE':
      return 'DOUBLE';
    case 'DECIMAL':
      return 'DECIMAL(18,6)';
    case 'BOOLEAN':
      return 'BOOLEAN';
    case 'DATE':
      return 'DATE';
    case 'TIMESTAMP':
      return 'TIMESTAMP';
    case 'VARCHAR':
    default:
      return 'VARCHAR';
  }
}

function parenDepthAt(text: string, index: number): number {
  let depth = 0;
  for (let i = 0; i < index; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
  }
  return depth;
}

/** True when the query has a top-level ORDER BY (not only inside a subquery). */
export function hasTopLevelOrderBy(sql: string): boolean {
  const masked = maskSql(sql).masked;
  const pattern = /\border\s+by\b/gi;
  let match = pattern.exec(masked);
  while (match) {
    if (parenDepthAt(masked, match.index) === 0) return true;
    match = pattern.exec(masked);
  }
  return false;
}

async function createWorkingTables(
  conn: DuckDBConnection,
  schema: readonly SchemaTable[],
): Promise<void> {
  for (const table of schema) {
    const columns = table.columns
      .map(
        (column) => `${quote(column.name)} ${duckDbType(column.sqlType)}`,
      )
      .join(', ');
    await conn.run(`DROP TABLE IF EXISTS ${quote(table.name)}`);
    await conn.run(`CREATE TEMP TABLE ${quote(table.name)} (${columns})`);
  }
}

async function loadUniverse(
  conn: DuckDBConnection,
  schema: readonly SchemaTable[],
  database: WitnessDatabase,
): Promise<void> {
  for (const table of schema) {
    await conn.run(`DELETE FROM ${quote(table.name)}`);
    const rows = database.tables[table.name] ?? [];
    if (rows.length === 0) continue;

    const columnList = table.columns
      .map((column) => quote(column.name))
      .join(', ');
    const values = rows
      .map((row) => {
        const cells = table.columns.map((column) =>
          formatSqlLiteral(row[column.name] ?? null, column.sqlType),
        );
        return `(${cells.join(', ')})`;
      })
      .join(',\n');

    await conn.run(
      `INSERT INTO ${quote(table.name)} (${columnList}) VALUES ${values}`,
    );
  }
}

async function runQuery(
  conn: DuckDBConnection,
  sql: string,
): Promise<QueryOutput> {
  const reader = await conn.runAndReadAll(sql);
  const columns = reader.columnNames();
  const rows = reader.getRows();
  return { columns, rows: toTableRows(rows, columns) };
}

async function safeRun(
  conn: DuckDBConnection,
  sql: string,
): Promise<RunResult> {
  try {
    return { output: await runQuery(conn, sql), error: null };
  } catch (error) {
    return { output: null, error: errorMessage(error) };
  }
}

function emptyOutput(): QueryOutput {
  return { columns: [], rows: [] };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  const left = sorted[middle - 1] ?? 0;
  const right = sorted[middle] ?? 0;
  return (left + right) / 2;
}

async function extractRealSubset(
  conn: DuckDBConnection,
  schema: readonly SchemaTable[],
): Promise<WitnessDatabase | null> {
  const tables: Record<string, Record<string, CellValue>[]> = {};
  for (const table of schema) {
    try {
      const output = await runQuery(
        conn,
        `SELECT * FROM ${quote(table.name)} LIMIT ${REAL_SUBSET_LIMIT}`,
      );
      const rows = output.rows.map((row) => {
        const mapped: Record<string, CellValue> = {};
        for (const column of table.columns) {
          const exact = row[column.name];
          if (exact !== undefined) {
            mapped[column.name] = exact;
            continue;
          }
          const lower = column.name.toLowerCase();
          const foundKey = Object.keys(row).find(
            (key) => key.toLowerCase() === lower,
          );
          mapped[column.name] = foundKey ? row[foundKey] ?? null : null;
        }
        return mapped;
      });
      tables[table.name] = rows;
    } catch {
      return null;
    }
  }
  return { tables };
}

async function checkRealDataset(
  sqlitePath: string,
  originalSql: string,
  rewriteSql: string,
  orderSensitive: boolean,
  benchmarkRuns: number,
  schema: readonly SchemaTable[],
): Promise<RealDatasetCheck> {
  const resolvedPath = resolve(sqlitePath);
  const displayPath = basename(resolvedPath);
  if (!existsSync(resolvedPath)) {
    return {
      report: {
        path: displayPath,
        available: false,
        equivalent: false,
        category: 'EXECUTION_ERROR',
        origRowCount: 0,
        rewriteRowCount: 0,
        diff: null,
        error: `Real dataset not found: ${displayPath}.`,
      },
      benchmark: null,
      subset: null,
    };
  }

  let instance: Awaited<ReturnType<typeof DuckDBInstance.create>> | null = null;
  let conn: DuckDBConnection | null = null;

  try {
    instance = await DuckDBInstance.create(':memory:');
    conn = await instance.connect();
    await conn.run(
      `ATTACH ${escapeSqlString(resolvedPath)} AS rw_real (READ_ONLY)`,
    );
    await conn.run('USE rw_real');

    const originalRun = await safeRun(conn, originalSql);
    const rewriteRun = await safeRun(conn, rewriteSql);

    const origRowCount = originalRun.output?.rows.length ?? 0;
    const rewriteRowCount = rewriteRun.output?.rows.length ?? 0;

    if (originalRun.error && rewriteRun.error) {
      return {
        report: {
          path: resolvedPath,
          available: true,
          equivalent: false,
          category: 'EXECUTION_ERROR',
          origRowCount,
          rewriteRowCount,
          diff: null,
          error: `Both queries failed on the real dataset. Original: ${originalRun.error} Rewrite: ${rewriteRun.error}`,
        },
        benchmark: null,
        subset: null,
      };
    }

    const diff = compareQueryOutputs(
      originalRun.output ?? emptyOutput(),
      rewriteRun.output ?? emptyOutput(),
      {
        orderSensitive,
        context: {
          originalSql,
          rewriteSql,
          originalError: originalRun.error,
          rewriteError: rewriteRun.error,
        },
      },
    );

    let benchmark: BenchmarkResult | null = null;
    if (!originalRun.error && !rewriteRun.error) {
      // Warm both queries, then take the median of timed runs.
      await safeRun(conn, originalSql);
      await safeRun(conn, rewriteSql);

      const originalTimes: number[] = [];
      const rewriteTimes: number[] = [];
      const runs = Math.max(1, Math.trunc(benchmarkRuns));
      for (let index = 0; index < runs; index += 1) {
        const startOriginal = performance.now();
        await safeRun(conn, originalSql);
        originalTimes.push(performance.now() - startOriginal);

        const startRewrite = performance.now();
        await safeRun(conn, rewriteSql);
        rewriteTimes.push(performance.now() - startRewrite);
      }

      const origMs = median(originalTimes);
      const rewriteMs = median(rewriteTimes);
      benchmark = {
        origMs,
        rewriteMs,
        speedup: rewriteMs > 0 ? origMs / rewriteMs : 0,
        runs,
        originalRows: origRowCount,
        rewriteRows: rewriteRowCount,
      };
    }

    const subset = diff.equivalent
      ? null
      : await extractRealSubset(conn, schema);

    return {
      report: {
        path: displayPath,
        available: true,
        equivalent: diff.equivalent,
        category: diff.category,
        origRowCount,
        rewriteRowCount,
        diff,
        error:
          originalRun.error ?? rewriteRun.error ?? null,
      },
      benchmark,
      subset,
    };
  } catch (error) {
    return {
      report: {
        path: displayPath,
        available: false,
        equivalent: false,
        category: 'EXECUTION_ERROR',
        origRowCount: 0,
        rewriteRowCount: 0,
        diff: null,
        error: errorMessage(error),
      },
      benchmark: null,
      subset: null,
    };
  } finally {
    try {
      conn?.closeSync();
    } catch {
      // ignore close errors
    }
    try {
      instance?.closeSync();
    } catch {
      // ignore close errors
    }
  }
}

function baseLimitations(
  universesRun: number,
  universesRequested: number,
  hasRealDataset: boolean,
  hasNondeterminism: boolean,
  mode: 'verify' | 'optimize',
): string[] {
  const limitations = [
    `Bounded equivalence: ${universesRun} of ${universesRequested} generated universes were checked, not every possible database. A passing run is evidence, not a universal proof.`,
    'Only single read-only SELECT / WITH...SELECT statements are supported. External tables, user-defined functions, and non-SQL side effects are out of scope.',
    'Numeric comparison uses a 1e-6 tolerance; bit-identical floating-point output is not required.',
  ];
  if (!hasRealDataset) {
    limitations.push(
      'No real dataset was supplied, so real-world NULL distributions and data skew were approximated by synthetic universes.',
    );
  }
  if (hasNondeterminism) {
    limitations.push(
      'Nondeterministic calls were detected; repeated runs may produce different rows, so equivalence for those queries is not reproducible.',
    );
  }
  if (mode === 'optimize') {
    limitations.push(
      'Benchmark timings are wall-clock medians and vary with hardware, cache state, and DuckDB version.',
    );
  }
  return limitations;
}

/**
 * Verify that two read-only queries are equivalent over (a) a bounded set of
 * adversarial synthetic universes and (b) the supplied real dataset, if any.
 */
export async function verifySqlEquivalence(
  request: VerificationRequest,
): Promise<VerificationReport> {
  const startedAt = performance.now();
  const mode = request.mode ?? 'verify';
  const seed = request.seed ?? DEFAULT_SEED;
  const maxUniverses = Math.max(
    0,
    Math.trunc(request.maxUniverses ?? DEFAULT_MAX_UNIVERSES),
  );
  const budgetMs = Math.max(0, request.budgetMs ?? DEFAULT_BUDGET_MS);
  const benchmarkRuns = Math.max(
    1,
    Math.trunc(request.benchmarkRuns ?? DEFAULT_BENCHMARK_RUNS),
  );

  const warnings: string[] = [];
  const errors: string[] = [];

  const schemaSafety = validateSchemaDDL(request.schemaDDL);
  const originalSafety = validateReadOnlySql(request.originalSql);
  const rewriteSafety = validateReadOnlySql(request.rewriteSql);

  for (const warning of [
    ...schemaSafety.warnings,
    ...originalSafety.warnings,
    ...rewriteSafety.warnings,
  ]) {
    if (!warnings.includes(warning)) warnings.push(warning);
  }

  const safetyErrors = [
    ...schemaSafety.errors.map((error) => `Schema: ${error}`),
    ...originalSafety.errors.map((error) => `Original query: ${error}`),
    ...rewriteSafety.errors.map((error) => `Rewritten query: ${error}`),
  ];

  if (safetyErrors.length > 0) {
    errors.push(...safetyErrors);
    return {
      verdict: 'UNSUPPORTED',
      equivalent: false,
      category: 'EXECUTION_ERROR',
      mode,
      universesRun: 0,
      universesRequested: maxUniverses,
      divergences: 0,
      firstDivergence: null,
      realDataset: null,
      benchmark: null,
      warnings,
      errors,
      scopeSummary: `Rejected before execution by the fail-closed SQL safety validator: ${safetyErrors.join(' ')}`,
      limitations: [
        'The request was not executed. Fix the reported safety errors and try again.',
      ],
      witnessSql: null,
      elapsedMs: performance.now() - startedAt,
      seed,
    };
  }

  const schema = parseSchemaDDL(request.schemaDDL);
  if (schema.length === 0) {
    errors.push('Schema DDL did not yield any parseable CREATE TABLE statement.');
    return {
      verdict: 'UNSUPPORTED',
      equivalent: false,
      category: 'EXECUTION_ERROR',
      mode,
      universesRun: 0,
      universesRequested: maxUniverses,
      divergences: 0,
      firstDivergence: null,
      realDataset: null,
      benchmark: null,
      warnings,
      errors,
      scopeSummary:
        'Rejected before execution: the schema DDL contains no parseable CREATE TABLE statement.',
      limitations: ['The request was not executed.'],
      witnessSql: null,
      elapsedMs: performance.now() - startedAt,
      seed,
    };
  }

  const orderSensitive =
    request.orderSensitive ??
    (hasTopLevelOrderBy(request.originalSql) ||
      hasTopLevelOrderBy(request.rewriteSql));

  const literals = extractSqlLiterals(
    `${request.originalSql}\n${request.rewriteSql}`,
  );

  let instance: Awaited<ReturnType<typeof DuckDBInstance.create>> | null = null;
  let conn: DuckDBConnection | null = null;

  try {
    instance = await DuckDBInstance.create(':memory:');
    conn = await instance.connect();
    const workingConnection: DuckDBConnection = conn;
    await createWorkingTables(workingConnection, schema);

    // Real dataset check first: it is the strongest evidence available.
    let realDataset: RealDatasetReport | null = null;
    let benchmark: BenchmarkResult | null = null;
    let realSubset: WitnessDatabase | null = null;
    if (request.sqlitePath) {
      const realCheck = await checkRealDataset(
        request.sqlitePath,
        request.originalSql,
        request.rewriteSql,
        orderSensitive,
        benchmarkRuns,
        schema,
      );
      realDataset = realCheck.report;
      benchmark = realCheck.benchmark;
      realSubset = realCheck.subset;
      if (!realCheck.report.available && realCheck.report.error) {
        warnings.push(realCheck.report.error);
      }
    }

    const predicate = async (database: WitnessDatabase): Promise<boolean> => {
      try {
        await loadUniverse(workingConnection, schema, database);
        const originalRun = await safeRun(
          workingConnection,
          request.originalSql,
        );
        const rewriteRun = await safeRun(
          workingConnection,
          request.rewriteSql,
        );
        if (originalRun.error && rewriteRun.error) return false;
        if (originalRun.error || rewriteRun.error) return true;
        const diff = compareQueryOutputs(
          originalRun.output ?? emptyOutput(),
          rewriteRun.output ?? emptyOutput(),
          {
            orderSensitive,
            context: {
              originalSql: request.originalSql,
              rewriteSql: request.rewriteSql,
            },
          },
        );
        return !diff.equivalent;
      } catch {
        // A candidate that cannot even be loaded is not a usable witness.
        return false;
      }
    };

    const universes = generateUniverses(schema, literals, {
      seed,
      maxUniverses,
      priorityColumns: literals.identifiers,
    });

    const deadline = performance.now() + budgetMs;
    let universesRun = 0;
    let firstDivergence: UniverseDivergence | null = null;

    for (const universe of universes) {
      if (performance.now() > deadline) {
        warnings.push(
          `Fuzzing budget of ${budgetMs}ms was exhausted after ${universesRun} of ${universes.length} universes; coverage is bounded accordingly.`,
        );
        break;
      }

      universesRun += 1;
      await loadUniverse(workingConnection, schema, universe.database);
      const originalRun = await safeRun(workingConnection, request.originalSql);
      const rewriteRun = await safeRun(workingConnection, request.rewriteSql);

      if (originalRun.error && rewriteRun.error) continue;

      const diff = compareQueryOutputs(
        originalRun.output ?? emptyOutput(),
        rewriteRun.output ?? emptyOutput(),
        {
          orderSensitive,
          context: {
            originalSql: request.originalSql,
            rewriteSql: request.rewriteSql,
            originalError: originalRun.error,
            rewriteError: rewriteRun.error,
          },
        },
      );

      if (diff.equivalent) continue;

      const rowsBeforeMinimize = countRows(universe.database);
      const minimized = await minimizeWitness(
        universe.database,
        predicate,
        schema,
      );

      // Re-run the minimal witness so the reported diff/category describe the
      // exact artifact the user receives.
      await loadUniverse(workingConnection, schema, minimized.witness);
      const minimalOriginal = await safeRun(workingConnection, request.originalSql);
      const minimalRewrite = await safeRun(workingConnection, request.rewriteSql);
      const minimalDiff = compareQueryOutputs(
        minimalOriginal.output ?? emptyOutput(),
        minimalRewrite.output ?? emptyOutput(),
        {
          orderSensitive,
          context: {
            originalSql: request.originalSql,
            rewriteSql: request.rewriteSql,
            originalError: minimalOriginal.error,
            rewriteError: minimalRewrite.error,
          },
        },
      );

      firstDivergence = {
        universeIndex: universe.index,
        strategy: universe.strategy,
        // Nondeterministic SQL can flip between runs; fall back to the diff
        // that originally found the failure if the replay agrees.
        diff: minimalDiff.equivalent ? diff : minimalDiff,
        witness: minimized.witness,
        originalRowsBeforeMinimize: rowsBeforeMinimize,
        minimalRows: minimized.minimalRows,
        minimizationIterations: minimized.iterations,
        originalError: minimalOriginal.error,
        rewriteError: minimalRewrite.error,
      };
      break;
    }

    // If the real dataset diverged but synthetic fuzzing did not, try to
    // extract a witness by subsetting the real rows and delta-debugging them.
    if (
      firstDivergence === null &&
      realDataset !== null &&
      realDataset.available &&
      !realDataset.equivalent &&
      realSubset !== null
    ) {
      if (await predicate(realSubset)) {
        const subsetRows = countRows(realSubset);
        const minimized = await minimizeWitness(realSubset, predicate, schema);
        await loadUniverse(workingConnection, schema, minimized.witness);
        const minimalOriginal = await safeRun(workingConnection, request.originalSql);
        const minimalRewrite = await safeRun(workingConnection, request.rewriteSql);
        const minimalDiff = compareQueryOutputs(
          minimalOriginal.output ?? emptyOutput(),
          minimalRewrite.output ?? emptyOutput(),
          {
            orderSensitive,
            context: {
              originalSql: request.originalSql,
              rewriteSql: request.rewriteSql,
              originalError: minimalOriginal.error,
              rewriteError: minimalRewrite.error,
            },
          },
        );
        firstDivergence = {
          universeIndex: -1,
          strategy: 'real-dataset-subset',
          diff: minimalDiff.equivalent ? realDataset.diff ?? minimalDiff : minimalDiff,
          witness: minimized.witness,
          originalRowsBeforeMinimize: subsetRows,
          minimalRows: minimized.minimalRows,
          minimizationIterations: minimized.iterations,
          originalError: minimalOriginal.error,
          rewriteError: minimalRewrite.error,
        };
      }
    }

    const divergent =
      firstDivergence !== null ||
      (realDataset !== null && realDataset.available && !realDataset.equivalent);

    const category: DivergenceCategory = firstDivergence
      ? firstDivergence.diff.category
      : realDataset && realDataset.available && !realDataset.equivalent
        ? realDataset.category
        : 'EQUIVALENT';

    const witnessSql =
      firstDivergence !== null
        ? renderWitnessSql(
            request.schemaDDL,
            firstDivergence.witness,
            request.originalSql,
            request.rewriteSql,
          )
        : null;

    const hasNondeterminism = warnings.some((warning) =>
      warning.startsWith('Nondeterministic'),
    );

    const realDescription = realDataset
      ? realDataset.available
        ? ` and the real dataset (${realDataset.path})`
        : ` (real dataset unavailable: ${realDataset.error ?? 'unknown error'})`
      : ' (no real dataset supplied)';

    const witnessDescription = firstDivergence
      ? `Minimal witness: ${firstDivergence.minimalRows} row(s).`
      : 'The real dataset diverged; no synthetic witness was minimized.';
    const scopeSummary = divergent
      ? `Divergence found after checking ${universesRun} synthetic adversarial universes${realDescription}. ${witnessDescription}`
      : `No divergence found across ${universesRun} synthetic adversarial universes${realDescription}. Equivalence is bounded to this search.`;

    return {
      verdict: divergent ? 'DIVERGENT' : 'EQUIVALENT_BOUNDED',
      equivalent: !divergent,
      category: divergent ? category : 'EQUIVALENT',
      mode,
      universesRun,
      universesRequested: maxUniverses,
      divergences: divergent ? 1 : 0,
      firstDivergence,
      realDataset,
      benchmark,
      warnings,
      errors,
      scopeSummary,
      limitations: baseLimitations(
        universesRun,
        maxUniverses,
        realDataset !== null && realDataset.available,
        hasNondeterminism,
        mode,
      ),
      witnessSql,
      elapsedMs: performance.now() - startedAt,
      seed,
    };
  } catch (error) {
    errors.push(errorMessage(error));
    return {
      verdict: 'UNSUPPORTED',
      equivalent: false,
      category: 'EXECUTION_ERROR',
      mode,
      universesRun: 0,
      universesRequested: maxUniverses,
      divergences: 0,
      firstDivergence: null,
      realDataset: null,
      benchmark: null,
      warnings,
      errors,
      scopeSummary: `Verification failed before completing: ${errorMessage(error)}`,
      limitations: [
        'The verifier did not complete; no equivalence claim is made.',
      ],
      witnessSql: null,
      elapsedMs: performance.now() - startedAt,
      seed,
    };
  } finally {
    try {
      conn?.closeSync();
    } catch {
      // ignore
    }
    try {
      instance?.closeSync();
    } catch {
      // ignore
    }
  }
}

/** Re-exported for callers that want to compare two already-materialized outputs. */
export type { BagDiff, QueryOutput };
