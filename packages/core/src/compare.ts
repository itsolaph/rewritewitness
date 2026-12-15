/**
 * Exact bag comparison of two DuckDB query outputs, plus heuristic
 * classification of the likely SQL rewrite bug.
 */

import { maskSql } from './safety.js';
import type {
  BagDiff,
  CellValue,
  DivergenceCategory,
  TableRow,
} from './types.js';

export interface QueryOutput {
  columns: string[];
  rows: TableRow[];
}

export interface DivergenceContext {
  originalSql?: string;
  rewriteSql?: string;
  originalError?: string | null;
  rewriteError?: string | null;
  /** True when both sides contain the same distinct keys but different counts. */
  multiplicityOnly?: boolean;
}

export interface CompareOptions {
  orderSensitive?: boolean;
  /** Numeric tolerance used when normalizing floats. Default 1e-6. */
  tolerance?: number;
  context?: DivergenceContext;
}

const DEFAULT_TOLERANCE = 1e-6;

function normalizeNumber(value: number, tolerance: number): number | string {
  if (!Number.isFinite(value)) return String(value);
  const safeTolerance =
    Number.isFinite(tolerance) && tolerance > 0 ? tolerance : DEFAULT_TOLERANCE;
  const digits = Math.max(
    0,
    Math.min(12, Math.round(-Math.log10(safeTolerance))),
  );
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(',')}}`;
}

/**
 * Convert a value returned by the DuckDB driver into a plain cell value.
 *
 * DuckDB returns BIGINT as bigint, DECIMAL/DATE/TIMESTAMP as wrapper objects,
 * and BLOBs as Uint8Array. We canonicalize all of those deterministically so
 * two logically equal results compare equal regardless of physical type.
 */
export function normalizeCellValue(
  value: unknown,
  tolerance = DEFAULT_TOLERANCE,
): CellValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return normalizeNumber(value, tolerance);
  if (typeof value === 'bigint') {
    if (
      value <= BigInt(Number.MAX_SAFE_INTEGER) &&
      value >= BigInt(Number.MIN_SAFE_INTEGER)
    ) {
      return Number(value);
    }
    return value.toString();
  }
  if (typeof value === 'string') return value;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }
  if (value instanceof Uint8Array) {
    return `0x${Array.from(value)
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')}`;
  }
  if (Array.isArray(value)) return stableJson(value);

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const scale = record['scale'];
    const unscaled = record['value'];
    if (typeof scale === 'number' && typeof unscaled === 'bigint') {
      const numeric = Number(unscaled) / 10 ** scale;
      return normalizeNumber(numeric, tolerance);
    }
    if (typeof record['days'] === 'number') {
      return String(value);
    }
    if (typeof record['micros'] === 'bigint') {
      return String(value);
    }
    const customToString = record['toString'];
    if (
      typeof customToString === 'function' &&
      customToString !== Object.prototype.toString
    ) {
      return String(value);
    }
    return stableJson(value);
  }

  return String(value);
}

/** Convert positional DuckDB rows into objects keyed by column name. */
export function toTableRows(
  rows: readonly (readonly unknown[])[],
  columns: readonly string[],
  tolerance = DEFAULT_TOLERANCE,
): TableRow[] {
  return rows.map((row) => {
    const record: TableRow = {};
    for (let index = 0; index < columns.length; index += 1) {
      const column = columns[index];
      if (column === undefined) continue;
      record[column] = normalizeCellValue(row[index], tolerance);
    }
    return record;
  });
}

function canonicalValue(value: CellValue): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return `bool:${value ? '1' : '0'}`;
  if (typeof value === 'number') return `num:${String(value)}`;
  return `str:${JSON.stringify(value)}`;
}

function canonicalRow(
  row: TableRow,
  columns: readonly string[],
  tolerance: number,
): string {
  return columns
    .map((column) =>
      canonicalValue(normalizeCellValue(row[column] ?? null, tolerance)),
    )
    .join('\u0001');
}

function rowKey(
  row: TableRow,
  columns: readonly string[],
  tolerance: number,
): string {
  return canonicalRow(row, columns, tolerance);
}

interface CountEntry {
  row: TableRow;
  count: number;
}

function addCount(
  map: Map<string, CountEntry>,
  key: string,
  row: TableRow,
): void {
  const existing = map.get(key);
  if (existing) {
    existing.count += 1;
  } else {
    map.set(key, { row, count: 1 });
  }
}

function maskedLower(sql: string | undefined): string {
  if (!sql) return '';
  return maskSql(sql).masked.toLowerCase();
}

/**
 * Classify a divergence using the observed diff plus the SQL text.
 *
 * These are deliberately ordered from most-specific syntactic signature to
 * least-specific fallback. They are diagnostics, not proofs.
 */
export function classifyDivergence(
  diff: BagDiff,
  context: DivergenceContext = {},
): DivergenceCategory {
  if (context.originalError || context.rewriteError) {
    return 'EXECUTION_ERROR';
  }
  if (diff.columnMismatch) return 'SCHEMA_COLUMN_MISMATCH';
  if (diff.equivalent) return 'EQUIVALENT';

  const original = maskedLower(context.originalSql);
  const rewrite = maskedLower(context.rewriteSql);
  const combined = `${original} ${rewrite}`;

  const hasJoin = /\bjoin\b/.test(combined);
  const hasLeftJoin =
    /\bleft\s+(?:outer\s+)?join\b/.test(original) ||
    /\bleft\s+(?:outer\s+)?join\b/.test(rewrite);
  const hasAggregate = /\b(?:count|sum|avg|min|max|total)\s*\(/.test(combined);
  const hasNotIn =
    /\bnot\s+in\b/.test(original) || /\bnot\s+in\b/.test(rewrite);
  const hasNotExists =
    /\bnot\s+exists\b/.test(original) || /\bnot\s+exists\b/.test(rewrite);

  if (hasNotIn && hasNotExists) {
    return 'NULL_THREE_VALUED_LOGIC';
  }

  const hasUnion = /\bunion\b/.test(original) || /\bunion\b/.test(rewrite);
  const unionAllOriginal = /\bunion\s+all\b/.test(original);
  const unionAllRewrite = /\bunion\s+all\b/.test(rewrite);
  if (hasUnion && unionAllOriginal !== unionAllRewrite) {
    return 'BAG_DUPLICATE_MISMATCH';
  }

  const countStarOriginal = /\bcount\s*\(\s*\*\s*\)/.test(original);
  const countStarRewrite = /\bcount\s*\(\s*\*\s*\)/.test(rewrite);
  const countColumnOriginal = /\bcount\s*\(\s*(?!\*)[^)]+\)/.test(original);
  const countColumnRewrite = /\bcount\s*\(\s*(?!\*)[^)]+\)/.test(rewrite);
  if (
    (countStarOriginal && countColumnRewrite) ||
    (countColumnOriginal && countStarRewrite)
  ) {
    return 'AGGREGATE_NULL_MISMATCH';
  }

  const avgOriginal = /\bavg\s*\(/.test(original);
  const avgRewrite = /\bavg\s*\(/.test(rewrite);
  const sumOrCountOriginal = /\b(?:sum|count)\s*\(/.test(original);
  const sumOrCountRewrite = /\b(?:sum|count)\s*\(/.test(rewrite);
  if (
    (avgOriginal && sumOrCountRewrite) ||
    (avgRewrite && sumOrCountOriginal)
  ) {
    return 'AGGREGATE_NULL_MISMATCH';
  }

  if (hasLeftJoin && diff.origRowCount > diff.rewriteRowCount) {
    return 'EMPTY_GROUP_OR_LEFT_JOIN_DROP';
  }

  if (hasJoin && hasAggregate) {
    return 'JOIN_FANOUT_DUPLICATION';
  }

  if (diff.origRowCount === 0 || diff.rewriteRowCount === 0) {
    return 'EMPTY_GROUP_OR_LEFT_JOIN_DROP';
  }

  if (hasJoin && diff.rewriteRowCount > diff.origRowCount) {
    return 'JOIN_FANOUT_DUPLICATION';
  }

  if (context.multiplicityOnly === true) {
    return 'BAG_DUPLICATE_MISMATCH';
  }

  return 'ROW_VALUE_MISMATCH';
}

function emptyDiff(
  original: QueryOutput,
  rewrite: QueryOutput,
  category: DivergenceCategory,
  columnMismatch: boolean,
): BagDiff {
  return {
    equivalent: false,
    columnMismatch,
    onlyInOriginal: [...original.rows],
    onlyInRewrite: [...rewrite.rows],
    countMismatches: Math.max(original.rows.length, rewrite.rows.length),
    origRowCount: original.rows.length,
    rewriteRowCount: rewrite.rows.length,
    category,
    orderMismatch: false,
  };
}

/**
 * Compare two query outputs as multisets (bags), or as ordered sequences when
 * `orderSensitive` is true.
 *
 * NULL is distinct from the string "NULL" and from the empty string. Numeric
 * values are rounded consistently to the configured tolerance.
 */
export function compareQueryOutputs(
  original: QueryOutput,
  rewrite: QueryOutput,
  options: CompareOptions = {},
): BagDiff {
  const context = options.context ?? {};
  const columnMismatch =
    original.columns.length !== rewrite.columns.length ||
    original.columns.some(
      (column, index) => column !== rewrite.columns[index],
    );

  if (context.originalError || context.rewriteError) {
    return emptyDiff(original, rewrite, 'EXECUTION_ERROR', columnMismatch);
  }

  if (columnMismatch) {
    return emptyDiff(original, rewrite, 'SCHEMA_COLUMN_MISMATCH', true);
  }

  const columns = original.columns;
  const orderSensitive = options.orderSensitive === true;
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;

  const originalCounts = new Map<string, CountEntry>();
  for (const row of original.rows) {
    addCount(originalCounts, rowKey(row, columns, tolerance), row);
  }
  const rewriteCounts = new Map<string, CountEntry>();
  for (const row of rewrite.rows) {
    addCount(rewriteCounts, rowKey(row, columns, tolerance), row);
  }

  const onlyInOriginal: TableRow[] = [];
  const onlyInRewrite: TableRow[] = [];
  let countMismatches = 0;

  const allKeys = new Set<string>([
    ...originalCounts.keys(),
    ...rewriteCounts.keys(),
  ]);

  for (const key of allKeys) {
    const origEntry = originalCounts.get(key);
    const rewriteEntry = rewriteCounts.get(key);
    const origCount = origEntry?.count ?? 0;
    const rewriteCount = rewriteEntry?.count ?? 0;
    if (origCount === rewriteCount) continue;
    countMismatches += 1;

    if (origCount > rewriteCount && origEntry) {
      for (let i = 0; i < origCount - rewriteCount; i += 1) {
        onlyInOriginal.push(origEntry.row);
      }
    } else if (rewriteCount > origCount && rewriteEntry) {
      for (let i = 0; i < rewriteCount - origCount; i += 1) {
        onlyInRewrite.push(rewriteEntry.row);
      }
    }
  }

  const bagsEqual = countMismatches === 0;

  let orderMismatch = false;
  if (orderSensitive && bagsEqual) {
    const length = Math.min(original.rows.length, rewrite.rows.length);
    for (let index = 0; index < length; index += 1) {
      const left = original.rows[index];
      const right = rewrite.rows[index];
      if (!left || !right) {
        orderMismatch = true;
        break;
      }
      if (rowKey(left, columns, tolerance) !== rowKey(right, columns, tolerance)) {
        orderMismatch = true;
        break;
      }
    }
    if (original.rows.length !== rewrite.rows.length) orderMismatch = true;
  }

  const equivalent = bagsEqual && !orderMismatch;

  let multiplicityOnly = false;
  if (!bagsEqual) {
    multiplicityOnly = true;
    for (const key of allKeys) {
      if (!originalCounts.has(key) || !rewriteCounts.has(key)) {
        multiplicityOnly = false;
        break;
      }
    }
  }

  const diff: BagDiff = {
    equivalent,
    columnMismatch: false,
    onlyInOriginal,
    onlyInRewrite,
    countMismatches,
    origRowCount: original.rows.length,
    rewriteRowCount: rewrite.rows.length,
    category: 'EQUIVALENT',
    orderMismatch,
  };

  diff.category = equivalent
    ? 'EQUIVALENT'
    : orderMismatch && bagsEqual
      ? 'ROW_VALUE_MISMATCH'
      : classifyDivergence(diff, { ...context, multiplicityOnly });

  return diff;
}
