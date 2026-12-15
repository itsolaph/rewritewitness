/**
 * Zeller-style ddmin delta minimization plus a value-simplification pass, and
 * rendering of a standalone .sql witness reproduction script.
 */

import {
  formatSqlIdentifier,
  formatSqlLiteral,
  parseSchemaDDL,
} from './schema.js';
import type {
  CellValue,
  NormalizedSqlType,
  SchemaColumn,
  SchemaTable,
  TableRow,
  WitnessDatabase,
} from './types.js';

/** Returns true when the candidate database still reproduces the divergence. */
export type DivergencePredicate = (
  database: WitnessDatabase,
) => boolean | Promise<boolean>;

export interface MinimizeOptions {
  /** Hard guard against pathological predicates. Default 2000. */
  maxIterations?: number;
  /** Run the value simplification pass. Default true. */
  simplifyValues?: boolean;
  /** Number of simplification rounds. Default 2. */
  simplificationRounds?: number;
}

export interface MinimizeResult {
  witness: WitnessDatabase;
  originalRows: number;
  minimalRows: number;
  iterations: number;
  valueSimplifications: number;
}

interface RowRef {
  table: string;
  row: TableRow;
}

function cloneDatabase(database: WitnessDatabase): WitnessDatabase {
  const tables: Record<string, TableRow[]> = {};
  for (const [table, rows] of Object.entries(database.tables)) {
    tables[table] = rows.map((row) => ({ ...row }));
  }
  return { tables };
}

function flatten(database: WitnessDatabase): RowRef[] {
  const refs: RowRef[] = [];
  for (const [table, rows] of Object.entries(database.tables)) {
    for (const row of rows) refs.push({ table, row });
  }
  return refs;
}

function buildFromRefs(
  tableNames: readonly string[],
  refs: readonly RowRef[],
): WitnessDatabase {
  const tables: Record<string, TableRow[]> = {};
  for (const table of tableNames) tables[table] = [];
  for (const ref of refs) {
    const bucket = tables[ref.table];
    if (bucket) bucket.push(ref.row);
  }
  return { tables };
}

/** Count rows across all tables in a witness database. */
export function countRows(database: WitnessDatabase): number {
  let total = 0;
  for (const rows of Object.values(database.tables)) total += rows.length;
  return total;
}

function chunkRanges(length: number, chunks: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const size = Math.max(1, Math.ceil(length / chunks));
  for (let start = 0; start < length; start += size) {
    ranges.push([start, Math.min(length, start + size)]);
  }
  return ranges;
}

function schemaByTable(
  schema: readonly SchemaTable[],
): Map<string, SchemaTable> {
  const map = new Map<string, SchemaTable>();
  for (const table of schema) map.set(table.name, table);
  return map;
}

function simplificationCandidates(
  column: SchemaColumn,
): CellValue[] {
  const candidates: CellValue[] = [];
  if (column.nullable) candidates.push(null);

  switch (column.sqlType) {
    case 'INT':
    case 'DOUBLE':
    case 'DECIMAL':
      candidates.push(0, 1, 10, 100);
      break;
    case 'BOOLEAN':
      candidates.push(false, true);
      break;
    case 'DATE':
      candidates.push('2020-01-01');
      break;
    case 'TIMESTAMP':
      candidates.push('2020-01-01 00:00:00');
      break;
    case 'VARCHAR':
    default:
      candidates.push('a', 'b');
      break;
  }
  return candidates;
}

/**
 * Delta-debug a failing universe down to a 1-minimal witness.
 *
 * The predicate must return true only when the candidate still diverges (an
 * execution error counts as "no longer a divergence"). After row minimization
 * we try replacing non-PK values with NULL or short simple values while
 * preserving the divergence.
 */
export async function minimizeWitness(
  initial: WitnessDatabase,
  stillDiverges: DivergencePredicate,
  schema: readonly SchemaTable[] = [],
  options: MinimizeOptions = {},
): Promise<MinimizeResult> {
  const tableNames = Object.keys(initial.tables);
  const maxIterations = options.maxIterations ?? 2000;
  const simplifyValues = options.simplifyValues ?? true;
  const simplificationRounds = options.simplificationRounds ?? 2;

  let current = flatten(initial);
  const originalRows = current.length;
  let iterations = 0;

  const predicate = async (refs: readonly RowRef[]): Promise<boolean> => {
    if (iterations >= maxIterations) return false;
    iterations += 1;
    return stillDiverges(buildFromRefs(tableNames, refs));
  };

  // Classic ddmin: repeatedly try complements of chunks, then smaller chunks.
  let granularity = 2;
  while (current.length > 0 && iterations < maxIterations) {
    const ranges = chunkRanges(current.length, granularity);
    let reduced = false;

    for (const [start, end] of ranges) {
      const candidate = [
        ...current.slice(0, start),
        ...current.slice(end),
      ];
      if (candidate.length >= current.length) continue;
      if (await predicate(candidate)) {
        current = candidate;
        granularity = Math.max(2, granularity - 1);
        reduced = true;
        break;
      }
    }

    if (!reduced) {
      if (granularity >= current.length) break;
      granularity = Math.min(current.length, granularity * 2);
    }
  }

  // Guarantee 1-minimality: no single remaining row can be dropped.
  let changed = true;
  while (changed && iterations < maxIterations) {
    changed = false;
    for (let index = 0; index < current.length; index += 1) {
      const candidate = [
        ...current.slice(0, index),
        ...current.slice(index + 1),
      ];
      if (await predicate(candidate)) {
        current = candidate;
        changed = true;
        break;
      }
    }
  }

  // Value simplification.
  let valueSimplifications = 0;
  if (simplifyValues && schema.length > 0) {
    const schemaMap = schemaByTable(schema);
    for (let round = 0; round < simplificationRounds; round += 1) {
      let simplified = false;
      for (let index = 0; index < current.length; index += 1) {
        const ref = current[index];
        if (!ref) continue;
        const table = schemaMap.get(ref.table);
        if (!table) continue;

        for (const column of table.columns) {
          if (column.primaryKey) continue;
          const currentValue = ref.row[column.name] ?? null;
          const candidates = simplificationCandidates(column);
          // Already simplified (for example NULL or 0): do not churn it.
          if (candidates.includes(currentValue)) continue;
          for (const candidate of candidates) {
            if (candidate === currentValue) continue;
            if (candidate === null && !column.nullable) continue;

            const next = current.map((entry, entryIndex) =>
              entryIndex === index
                ? { table: entry.table, row: { ...entry.row, [column.name]: candidate } }
                : entry,
            );
            if (await predicate(next)) {
              current = next;
              valueSimplifications += 1;
              simplified = true;
              break;
            }
          }
        }
      }
      if (!simplified) break;
    }
  }

  const witness = buildFromRefs(tableNames, current);
  return {
    witness: cloneDatabase(witness),
    originalRows,
    minimalRows: countRows(witness),
    iterations,
    valueSimplifications,
  };
}

function portableType(sqlType: NormalizedSqlType): string {
  switch (sqlType) {
    case 'INT':
      return 'INTEGER';
    case 'DOUBLE':
      return 'DOUBLE PRECISION';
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

function ensureSemicolon(sql: string): string {
  const trimmed = sql.trim();
  return trimmed.endsWith(';') ? trimmed : `${trimmed};`;
}

/**
 * Render a standalone reproduction script from the parsed schema and the
 * minimal witness rows.
 *
 * The script deliberately omits PRIMARY KEY / NOT NULL / FOREIGN KEY
 * constraints so it executes cleanly even for minimized witnesses that are
 * intentionally impossible in the original database (for example, FK orphans
 * created by delta debugging).
 */
export function renderWitnessSql(
  schemaDDL: string,
  witnessTables: WitnessDatabase | Record<string, TableRow[]>,
  originalSql: string,
  rewriteSql: string,
): string {
  const schema = parseSchemaDDL(schemaDDL);
  const tables =
    'tables' in witnessTables
      ? (witnessTables as WitnessDatabase).tables
      : (witnessTables as Record<string, TableRow[]>);

  const lines: string[] = [];
  lines.push('-- RewriteWitness minimal counterexample');
  lines.push(
    '-- This data reproduces the divergence between the original and rewritten query.',
  );
  lines.push(
    '-- Portable SQL: DuckDB, SQLite 3.23+, and PostgreSQL accept this script.',
  );
  lines.push('');

  for (const table of schema) {
    lines.push(`CREATE TABLE ${formatSqlIdentifier(table.name)} (`);
    lines.push(
      table.columns
        .map(
          (column) =>
            `  ${formatSqlIdentifier(column.name)} ${portableType(column.sqlType)}`,
        )
        .join(',\n'),
    );
    lines.push(');');
    lines.push('');

    const rows = tables[table.name] ?? [];
    if (rows.length > 0) {
      const columnList = table.columns
        .map((column) => formatSqlIdentifier(column.name))
        .join(', ');
      const values = rows.map((row) => {
        const cells = table.columns.map((column) =>
          formatSqlLiteral(row[column.name] ?? null, column.sqlType),
        );
        return `  (${cells.join(', ')})`;
      });
      lines.push(
        `INSERT INTO ${formatSqlIdentifier(table.name)} (${columnList}) VALUES`,
      );
      lines.push(values.join(',\n') + ';');
      lines.push('');
    }
  }

  lines.push('-- ===== ORIGINAL QUERY =====');
  lines.push(ensureSemicolon(originalSql));
  lines.push('');
  lines.push('-- ===== REWRITTEN QUERY =====');
  lines.push(ensureSemicolon(rewriteSql));
  lines.push('');

  return lines.join('\n');
}
