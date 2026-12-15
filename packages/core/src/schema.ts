/**
 * DDL parsing, literal extraction, and SQL literal formatting.
 */

import { maskSql, splitSqlStatements } from './safety.js';
import type {
  CellValue,
  ForeignKeyRef,
  NormalizedSqlType,
  SchemaColumn,
  SchemaTable,
} from './types.js';

const CREATE_TABLE_RE =
  /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_$]*))\s*\(/i;

const COLUMN_RE =
  /^\s*(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_$]*))\s+([\s\S]*)$/;

const REFERENCE_RE =
  /REFERENCES\s+(?:"(?<t1>[^"]+)"|`(?<t2>[^`]+)`|\[(?<t3>[^\]]+)\]|(?<t4>[A-Za-z_][A-Za-z0-9_$]*))\s*\(\s*(?:"(?<c1>[^"]+)"|`(?<c2>[^`]+)`|\[(?<c3>[^\]]+)\]|(?<c4>[A-Za-z_][A-Za-z0-9_$]*))\s*\)/i;

const TYPE_STOP_RE =
  /\b(?:NOT|NULL|PRIMARY|DEFAULT|UNIQUE|REFERENCES|CHECK|COLLATE|GENERATED|AUTOINCREMENT|CONSTRAINT)\b/i;

const SQL_KEYWORDS = new Set([
  'all',
  'and',
  'any',
  'as',
  'asc',
  'between',
  'by',
  'case',
  'cast',
  'coalesce',
  'cross',
  'current_date',
  'current_time',
  'current_timestamp',
  'date',
  'desc',
  'distinct',
  'else',
  'end',
  'escape',
  'except',
  'exists',
  'false',
  'first',
  'from',
  'full',
  'group',
  'having',
  'ilike',
  'in',
  'inner',
  'intersect',
  'is',
  'join',
  'last',
  'left',
  'like',
  'limit',
  'max',
  'min',
  'not',
  'null',
  'nulls',
  'offset',
  'on',
  'or',
  'order',
  'outer',
  'right',
  'select',
  'similar',
  'some',
  'sum',
  'avg',
  'count',
  'then',
  'timestamp',
  'to',
  'true',
  'union',
  'when',
  'where',
]);

/** Normalize any SQL type spelling into the package's small type lattice. */
export function normalizeSqlType(rawType: string): NormalizedSqlType {
  const upper = rawType.trim().toUpperCase();
  const base = upper.replace(/\(.*$/, '').trim();

  if (base === 'DATE') return 'DATE';
  if (base.startsWith('TIMESTAMP') || base.startsWith('DATETIME')) {
    return 'TIMESTAMP';
  }
  if (base === 'BOOL' || base === 'BOOLEAN' || base === 'BIT') {
    return 'BOOLEAN';
  }
  if (base === 'DECIMAL' || base === 'NUMERIC') {
    return 'DECIMAL';
  }
  if (
    base === 'DOUBLE' ||
    base === 'DOUBLE PRECISION' ||
    base === 'REAL' ||
    base === 'FLOAT' ||
    base === 'FLOAT4' ||
    base === 'FLOAT8'
  ) {
    return 'DOUBLE';
  }
  if (
    base === 'INT' ||
    base === 'INTEGER' ||
    base === 'TINYINT' ||
    base === 'SMALLINT' ||
    base === 'BIGINT' ||
    base === 'HUGEINT' ||
    base === 'INT2' ||
    base === 'INT4' ||
    base === 'INT8' ||
    base === 'SIGNED' ||
    base === 'UNSIGNED' ||
    base === 'UTINYINT' ||
    base === 'USMALLINT' ||
    base === 'UINTEGER' ||
    base === 'UBIGINT'
  ) {
    return 'INT';
  }
  return 'VARCHAR';
}

function firstDefined(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (value !== undefined && value.length > 0) return value;
  }
  return undefined;
}

function unquoteIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    const next = text[i + 1] ?? '';

    if (inSingle) {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '"') {
        if (next === '"') {
          current += next;
          i += 1;
        } else {
          inDouble = false;
        }
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) parts.push(current.trim());
  return parts;
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    const next = text[i + 1] ?? '';
    if (inSingle) {
      if (ch === "'") {
        if (next === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (next === '"') i += 1;
        else inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '(') depth += 1;
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseReference(text: string): ForeignKeyRef | null {
  const match = REFERENCE_RE.exec(text);
  if (!match?.groups) return null;
  const table = firstDefined(
    match.groups['t1'],
    match.groups['t2'],
    match.groups['t3'],
    match.groups['t4'],
  );
  const column = firstDefined(
    match.groups['c1'],
    match.groups['c2'],
    match.groups['c3'],
    match.groups['c4'],
  );
  if (!table || !column) return null;
  return { table, column };
}

function parseColumnList(text: string): string[] {
  return splitTopLevel(text)
    .map((item) => unquoteIdentifier(item))
    .filter((item) => item.length > 0);
}

function findColumn(
  table: SchemaTable,
  name: string,
): SchemaColumn | undefined {
  const lower = name.toLowerCase();
  return table.columns.find((column) => column.name.toLowerCase() === lower);
}

/**
 * Parse one or more CREATE TABLE statements into structured schema tables.
 * Unparseable fragments are skipped rather than guessed at.
 */
export function parseSchemaDDL(ddl: string): SchemaTable[] {
  const tables: SchemaTable[] = [];
  const seen = new Set<string>();

  for (const statement of splitSqlStatements(ddl)) {
    const match = CREATE_TABLE_RE.exec(statement);
    if (!match) continue;

    const tableName = firstDefined(match[1], match[2], match[3], match[4]);
    if (!tableName) continue;
    const lowerName = tableName.toLowerCase();
    if (seen.has(lowerName)) continue;
    seen.add(lowerName);

    const openIndex = match.index + match[0].length - 1;
    const closeIndex = findMatchingParen(statement, openIndex);
    if (closeIndex < 0) continue;

    const body = statement.slice(openIndex + 1, closeIndex);
    const definitions = splitTopLevel(body);
    const columns: SchemaColumn[] = [];

    for (const definition of definitions) {
      const trimmed = definition.trim();
      if (trimmed.length === 0) continue;

      if (/^(?:CONSTRAINT\b[\s\S]*?)?\bPRIMARY\s+KEY\b/i.test(trimmed)) {
        const listMatch = /PRIMARY\s+KEY\s*\(([\s\S]*?)\)/i.exec(trimmed);
        if (listMatch?.[1]) {
          for (const name of parseColumnList(listMatch[1])) {
            const column = findColumn({ name: tableName, columns }, name);
            if (column) {
              column.primaryKey = true;
              column.nullable = false;
            }
          }
        }
        continue;
      }

      if (/^(?:CONSTRAINT\b[\s\S]*?)?\bFOREIGN\s+KEY\b/i.test(trimmed)) {
        const listMatch = /FOREIGN\s+KEY\s*\(([\s\S]*?)\)\s*REFERENCES/i.exec(
          trimmed,
        );
        const reference = parseReference(trimmed);
        if (listMatch?.[1] && reference) {
          for (const name of parseColumnList(listMatch[1])) {
            const column = findColumn({ name: tableName, columns }, name);
            if (column) column.foreignKey = reference;
          }
        }
        continue;
      }

      if (
        /^(?:CONSTRAINT|UNIQUE\b|CHECK\b|EXCLUDE\b|KEY\b|INDEX\b|FULLTEXT\b|SPATIAL\b)/i.test(
          trimmed,
        )
      ) {
        continue;
      }

      const columnMatch = COLUMN_RE.exec(trimmed);
      if (!columnMatch) continue;
      const columnName = firstDefined(
        columnMatch[1],
        columnMatch[2],
        columnMatch[3],
        columnMatch[4],
      );
      const rest = columnMatch[5] ?? '';
      if (!columnName) continue;

      const stop = TYPE_STOP_RE.exec(rest);
      const rawType = (stop ? rest.slice(0, stop.index) : rest).trim();
      const sqlType = normalizeSqlType(rawType);
      const notNull = /\bNOT\s+NULL\b/i.test(rest);
      const primaryKey = /\bPRIMARY\s+KEY\b/i.test(rest);
      const foreignKey = parseReference(rest);

      const column: SchemaColumn = {
        name: columnName,
        sqlType,
        nullable: !notNull && !primaryKey,
        primaryKey,
        foreignKey,
      };

      const existing = findColumn({ name: tableName, columns }, columnName);
      if (existing) {
        Object.assign(existing, column);
      } else {
        columns.push(column);
      }
    }

    if (columns.length > 0) {
      tables.push({ name: tableName, columns });
    }
  }

  return tables;
}

/** Literals and clause identifiers extracted from a user-provided query. */
export interface ExtractedLiterals {
  /** Decoded single-quoted string literals, deduplicated in order. */
  strings: string[];
  /** Numeric literals (negative values included when clearly signed). */
  numbers: number[];
  /** Column-like identifiers appearing in WHERE / ON / IN / HAVING clauses. */
  identifiers: string[];
}

function pushUnique<T>(items: T[], value: T): void {
  if (!items.includes(value)) items.push(value);
}

/**
 * Extract string literals, numeric literals, and identifiers referenced in
 * filter/join clauses. The fuzzer uses these to seed domain-exact values for
 * arbitrary user SQL instead of generic random strings.
 */
export function extractSqlLiterals(sql: string): ExtractedLiterals {
  const strings: string[] = [];
  const numbers: number[] = [];

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? '';
    const next = sql[i + 1] ?? '';

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    if (ch === "'") {
      let value = '';
      i += 1;
      while (i < sql.length) {
        const current = sql[i] ?? '';
        const following = sql[i + 1] ?? '';
        if (current === "'") {
          if (following === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        value += current;
        i += 1;
      }
      pushUnique(strings, value);
      continue;
    }

    if (ch === '"') {
      i += 1;
      while (i < sql.length) {
        const current = sql[i] ?? '';
        const following = sql[i + 1] ?? '';
        if (current === '"') {
          if (following === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const previous = i > 0 ? sql[i - 1] ?? '' : '';
      const previousPrevious = i > 1 ? sql[i - 2] ?? '' : '';
      if (!/[A-Za-z0-9_$]/.test(previous)) {
        const numberMatch = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(
          sql.slice(i),
        );
        if (numberMatch) {
          const raw = numberMatch[0];
          const value = Number(raw);
          if (Number.isFinite(value)) {
            const signed =
              previous === '-' &&
              (previousPrevious === '' || /[(\s,=<>!+\-*/%]/.test(previousPrevious));
            pushUnique(numbers, signed ? -value : value);
          }
          i += raw.length;
          continue;
        }
      }
    }

    i += 1;
  }

  const identifiers: string[] = [];
  const masked = maskSql(sql).masked;
  const clauseRe = /\b(?:WHERE|ON|HAVING|IN)\b/gi;
  let clauseMatch = clauseRe.exec(masked);
  while (clauseMatch) {
    const start = clauseMatch.index + clauseMatch[0].length;
    const tail = masked.slice(start, start + 600);
    const boundary = /\b(?:WHERE|ON|HAVING|GROUP\s+BY|ORDER\s+BY|LIMIT|OFFSET|UNION|EXCEPT|INTERSECT|RETURNING)\b/i.exec(
      tail,
    );
    const region = boundary ? tail.slice(0, boundary.index) : tail;

    const identRe = /\b[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)?\b/g;
    let identMatch = identRe.exec(region);
    while (identMatch) {
      const token = identMatch[0];
      const after = region.slice(identMatch.index + token.length);
      const isCall = /^\s*\(/.test(after);
      const lastPart = token.includes('.')
        ? token.slice(token.lastIndexOf('.') + 1)
        : token;
      if (
        !isCall &&
        !SQL_KEYWORDS.has(lastPart.toLowerCase()) &&
        !SQL_KEYWORDS.has(token.toLowerCase())
      ) {
        pushUnique(identifiers, token);
      }
      identMatch = identRe.exec(region);
    }
    clauseMatch = clauseRe.exec(masked);
  }

  return { strings, numbers, identifiers };
}

/** Format a single-quoted SQL string literal with '' escaping. */
export function escapeSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Quote an identifier for DuckDB / SQLite / PostgreSQL. */
export function formatSqlIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function isNumericString(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed);
}

/**
 * Safely format a value for an INSERT statement.
 *
 * Strings are escaped, NULL is rendered as SQL NULL (never the string "NULL"),
 * booleans as TRUE/FALSE, and finite numbers without locale-dependent
 * formatting. Non-finite numbers are rejected.
 */
export function formatSqlLiteral(
  value: CellValue,
  columnType: NormalizedSqlType,
): string {
  if (value === null) return 'NULL';

  if (typeof value === 'boolean') {
    return value ? 'TRUE' : 'FALSE';
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Cannot format non-finite number: ${String(value)}`);
    }
    if (columnType === 'INT') {
      return String(Math.trunc(value));
    }
    return String(value);
  }

  if (value.includes('\u0000')) {
    throw new Error('SQL literals cannot contain NUL characters.');
  }

  const trimmed = value.trim();
  if (
    (columnType === 'INT' ||
      columnType === 'DOUBLE' ||
      columnType === 'DECIMAL') &&
    isNumericString(trimmed)
  ) {
    return trimmed;
  }
  if (
    columnType === 'BOOLEAN' &&
    /^(?:true|false)$/i.test(trimmed)
  ) {
    return trimmed.toUpperCase();
  }
  return escapeSqlString(value);
}

/** Count all rows in a witness database. */
export function countWitnessRows(database: {
  tables: Record<string, Array<Record<string, unknown>>>;
}): number {
  let total = 0;
  for (const rows of Object.values(database.tables)) {
    total += rows.length;
  }
  return total;
}
