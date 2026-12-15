/**
 * Deterministic multi-strategy adversarial universe generator.
 *
 * Every universe is a tiny, valid-ish relational database. The strategies are
 * chosen to hit the failure modes that SQL rewrites actually exhibit:
 *
 *  A. empty / singleton relations
 *  B. NULL-poisoned nullable columns (especially join and filter keys)
 *  C. join fan-out and duplicate bags
 *  D. literals and boundary values extracted from the user's own queries
 *  E. seeded random relational fuzz with FK-consistent and FK-orphan mixes
 */

import { Prng } from './prng.js';
import type { ExtractedLiterals } from './schema.js';
import type {
  CellValue,
  SchemaColumn,
  SchemaTable,
  TableRow,
  WitnessDatabase,
} from './types.js';

export type FuzzStrategy =
  | 'empty'
  | 'singleton'
  | 'null-poison'
  | 'fanout'
  | 'duplicate-bag'
  | 'literal-boundary'
  | 'random';

export interface FuzzUniverse {
  index: number;
  strategy: FuzzStrategy;
  description: string;
  database: WitnessDatabase;
}

export interface FuzzOptions {
  seed?: number;
  /** Default 200. */
  maxUniverses?: number;
  /** Extra column names to prioritize when poisoning NULLs. */
  priorityColumns?: readonly string[];
}

const DEFAULT_MAX_UNIVERSES = 200;
const DEFAULT_SEED = 1337;

const DATE_POOL = ['2020-01-01', '2020-12-31', '1999-06-15'] as const;
const TIMESTAMP_POOL = [
  '2020-01-01 00:00:00',
  '2021-06-15 12:30:00',
  '1999-12-31 23:59:59',
] as const;
const FALLBACK_STRINGS = [
  'a',
  'b',
  'active',
  'paid',
  'pending',
  'NULL',
  '',
] as const;

interface BuildOptions {
  rowCounts: Record<string, number>;
  /** Keyed by `${table}.${column}`. */
  forcedValues?: Record<string, CellValue[]>;
  /** Keyed by `${table}.${column}`. */
  nullEveryOther?: Set<string>;
  /** Keyed by `${table}.${column}`. */
  nullAll?: Set<string>;
  /** Keyed by `${table}.${column}`. */
  orphanFks?: Set<string>;
  /** Duplicate non-PK values within a table while keeping PKs distinct. */
  duplicateNonKeyRows?: boolean;
  /** Replace the target table's rows with copies of the source table's rows. */
  crossTableCopies?: Array<[string, string]>;
}

function emptyDatabase(schema: readonly SchemaTable[]): WitnessDatabase {
  const tables: Record<string, TableRow[]> = {};
  for (const table of schema) tables[table.name] = [];
  return { tables };
}

function primaryKeyColumn(table: SchemaTable): SchemaColumn | null {
  return table.columns.find((column) => column.primaryKey) ?? null;
}

function orderTables(schema: readonly SchemaTable[]): SchemaTable[] {
  const byLowerName = new Map<string, SchemaTable>();
  for (const table of schema) byLowerName.set(table.name.toLowerCase(), table);

  const ordered: SchemaTable[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const visit = (table: SchemaTable): void => {
    const key = table.name.toLowerCase();
    if (visited.has(key) || visiting.has(key)) return;
    visiting.add(key);
    for (const column of table.columns) {
      if (!column.foreignKey) continue;
      const parent = byLowerName.get(column.foreignKey.table.toLowerCase());
      if (parent && parent.name.toLowerCase() !== key) visit(parent);
    }
    visiting.delete(key);
    visited.add(key);
    ordered.push(table);
  };

  for (const table of schema) visit(table);
  return ordered;
}

function uniqueNumbers(values: readonly number[]): number[] {
  const out: number[] = [];
  for (const value of values) {
    if (Number.isFinite(value) && !out.includes(value)) out.push(value);
  }
  return out;
}

function numericPool(literals: ExtractedLiterals): number[] {
  const values: number[] = [];
  for (const literal of literals.numbers) {
    values.push(literal, literal - 1, literal + 1);
  }
  values.push(0, -1, 1, 2, 3, 10, 100);
  return uniqueNumbers(values);
}

function stringPool(literals: ExtractedLiterals): string[] {
  const values: string[] = [];
  // Repeat extracted literals so the first rows of a table use domain values.
  for (const literal of literals.strings) values.push(literal);
  for (const literal of literals.strings) values.push(literal);
  for (const value of FALLBACK_STRINGS) values.push(value);
  return [...new Set(values)];
}

function valueForColumn(
  column: SchemaColumn,
  rowIndex: number,
  numbers: readonly number[],
  strings: readonly string[],
): CellValue {
  switch (column.sqlType) {
    case 'INT': {
      const value = numbers[rowIndex % Math.max(1, numbers.length)] ?? 1;
      return Math.trunc(value);
    }
    case 'DOUBLE':
    case 'DECIMAL': {
      return numbers[rowIndex % Math.max(1, numbers.length)] ?? 1;
    }
    case 'BOOLEAN':
      return rowIndex % 2 === 0;
    case 'DATE':
      return DATE_POOL[rowIndex % DATE_POOL.length] ?? '2020-01-01';
    case 'TIMESTAMP':
      return (
        TIMESTAMP_POOL[rowIndex % TIMESTAMP_POOL.length] ??
        '2020-01-01 00:00:00'
      );
    case 'VARCHAR':
    default: {
      return strings[rowIndex % Math.max(1, strings.length)] ?? 'a';
    }
  }
}

function primaryKeyValue(
  table: SchemaTable,
  column: SchemaColumn,
  rowIndex: number,
): CellValue {
  if (column.sqlType === 'INT') return rowIndex + 1;
  const prefix = table.name.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  return `${prefix}_${rowIndex + 1}`;
}

function orphanValue(column: SchemaColumn, rowIndex: number): CellValue {
  if (column.sqlType === 'INT') return 9000 + rowIndex;
  return `orphan_${rowIndex + 1}`;
}

function normalizeForcedValue(
  value: CellValue,
  column: SchemaColumn,
  rowIndex: number,
  numbers: readonly number[],
  strings: readonly string[],
): CellValue {
  if (value === null && !column.nullable) {
    return valueForColumn(column, rowIndex, numbers, strings);
  }
  if (
    typeof value === 'number' &&
    column.sqlType === 'INT'
  ) {
    return Math.trunc(value);
  }
  return value;
}

function buildDatabase(
  schema: readonly SchemaTable[],
  literals: ExtractedLiterals,
  options: BuildOptions,
): WitnessDatabase {
  const database = emptyDatabase(schema);
  const ordered = orderTables(schema);
  const numbers = numericPool(literals);
  const strings = stringPool(literals);
  const keyPools = new Map<string, CellValue[]>();

  for (const table of ordered) {
    const rowCount = Math.max(0, options.rowCounts[table.name] ?? 0);
    const rows: TableRow[] = [];
    const pkColumn = primaryKeyColumn(table);

    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
      const row: TableRow = {};
      for (const column of table.columns) {
        const key = `${table.name}.${column.name}`;
        let value: CellValue;

        if (column.primaryKey) {
          value = primaryKeyValue(table, column, rowIndex);
        } else if (options.forcedValues?.[key]) {
          const forced = options.forcedValues[key] ?? [];
          const candidate = forced[rowIndex % Math.max(1, forced.length)] ?? null;
          value = normalizeForcedValue(
            candidate,
            column,
            rowIndex,
            numbers,
            strings,
          );
        } else if (column.foreignKey) {
          if (options.orphanFks?.has(key)) {
            value = orphanValue(column, rowIndex);
          } else {
            const pool = keyPools.get(column.foreignKey.table);
            if (pool && pool.length > 0) {
              value = pool[rowIndex % pool.length] ?? pool[0] ?? null;
            } else {
              value = orphanValue(column, rowIndex);
            }
          }
        } else {
          value = valueForColumn(column, rowIndex, numbers, strings);
        }

        if (column.nullable && options.nullAll?.has(key)) {
          value = null;
        } else if (
          column.nullable &&
          options.nullEveryOther?.has(key) &&
          rowIndex % 2 === 0
        ) {
          value = null;
        }

        row[column.name] = value;
      }
      rows.push(row);
    }

    if (options.duplicateNonKeyRows && rows.length >= 2) {
      const first = rows[0];
      const second = rows[1];
      if (first && second) {
        for (const column of table.columns) {
          if (column.primaryKey) continue;
          second[column.name] = first[column.name] ?? null;
        }
      }
    }

    database.tables[table.name] = rows;
    keyPools.set(
      table.name,
      pkColumn
        ? rows.map((row) => row[pkColumn.name] ?? null)
        : rows.map(() => null),
    );
  }

  for (const [sourceName, targetName] of options.crossTableCopies ?? []) {
    const source = database.tables[sourceName];
    const target = database.tables[targetName];
    const targetTable = schema.find(
      (table) => table.name === targetName,
    );
    if (!source || !target || !targetTable) continue;
    database.tables[targetName] = source.map((sourceRow) => {
      const row: TableRow = {};
      for (const column of targetTable.columns) {
        row[column.name] = sourceRow[column.name] ?? null;
      }
      return row;
    });
  }

  return database;
}

function allTablesAt(schema: readonly SchemaTable[], count: number): Record<string, number> {
  const rowCounts: Record<string, number> = {};
  for (const table of schema) rowCounts[table.name] = count;
  return rowCounts;
}

function priorityColumnKeys(
  schema: readonly SchemaTable[],
  literals: ExtractedLiterals,
  extra: readonly string[],
): string[] {
  const extraLower = new Set(extra.map((name) => name.toLowerCase()));
  const scored: Array<{ key: string; score: number; order: number }> = [];
  let order = 0;

  for (const table of schema) {
    for (const column of table.columns) {
      if (!column.nullable) continue;
      const name = column.name.toLowerCase();
      let score = 0;
      if (column.foreignKey) score += 5;
      if (/state|status|amount|total|price|billing|count|sum|avg|paid/.test(name)) {
        score += 4;
      }
      if (name.endsWith('id') || name.endsWith('_id')) score += 2;
      if (
        literals.identifiers.some(
          (identifier) =>
            identifier.toLowerCase() === name ||
            identifier.toLowerCase().endsWith(`.${name}`),
        )
      ) {
        score += 3;
      }
      if (extraLower.has(name)) score += 6;
      scored.push({ key: `${table.name}.${column.name}`, score, order });
      order += 1;
    }
  }

  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.map((entry) => entry.key);
}

function columnByKey(
  schema: readonly SchemaTable[],
  key: string,
): { table: SchemaTable; column: SchemaColumn } | null {
  const separator = key.indexOf('.');
  if (separator < 0) return null;
  const tableName = key.slice(0, separator);
  const columnName = key.slice(separator + 1);
  const table = schema.find((candidate) => candidate.name === tableName);
  if (!table) return null;
  const column = table.columns.find(
    (candidate) => candidate.name === columnName,
  );
  if (!column) return null;
  return { table, column };
}

function tablesWithSameColumns(
  schema: readonly SchemaTable[],
): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < schema.length; i += 1) {
    const left = schema[i];
    if (!left) continue;
    const leftNames = left.columns
      .map((column) => column.name.toLowerCase())
      .sort()
      .join(',');
    for (let j = i + 1; j < schema.length; j += 1) {
      const right = schema[j];
      if (!right) continue;
      const rightNames = right.columns
        .map((column) => column.name.toLowerCase())
        .sort()
        .join(',');
      if (leftNames === rightNames) pairs.push([left.name, right.name]);
    }
  }
  return pairs;
}

function signature(database: WitnessDatabase): string {
  return JSON.stringify(database);
}

/**
 * Generate a deterministic, deduplicated list of adversarial universes.
 *
 * The output is capped at `maxUniverses` (default 200). Strategies are ordered
 * so the cheapest, most legible counterexamples appear first.
 */
export function generateUniverses(
  schema: readonly SchemaTable[],
  literals: ExtractedLiterals,
  options: FuzzOptions = {},
): FuzzUniverse[] {
  if (schema.length === 0) return [];

  const seed = options.seed ?? DEFAULT_SEED;
  const maxUniverses = Math.max(
    0,
    Math.trunc(options.maxUniverses ?? DEFAULT_MAX_UNIVERSES),
  );
  if (maxUniverses === 0) return [];

  const universes: FuzzUniverse[] = [];
  const seen = new Set<string>();
  // Reserve the tail of the budget for seeded random fuzz so strategy E is
  // never crowded out by a schema with many columns.
  const deterministicLimit = Math.max(
    1,
    Math.floor(maxUniverses * 0.75),
  );

  const add = (
    strategy: FuzzStrategy,
    description: string,
    database: WitnessDatabase,
  ): void => {
    const limit = strategy === 'random' ? maxUniverses : deterministicLimit;
    if (universes.length >= limit) return;
    const key = signature(database);
    if (seen.has(key)) return;
    seen.add(key);
    universes.push({
      index: universes.length,
      strategy,
      description,
      database,
    });
  };

  // Strategy A: empty and singleton relations.
  add('empty', 'All tables empty.', emptyDatabase(schema));
  add('singleton', 'One row in every table.', buildDatabase(schema, literals, {
    rowCounts: allTablesAt(schema, 1),
  }));
  for (const table of schema) {
    const rowCounts = allTablesAt(schema, 2);
    rowCounts[table.name] = 0;
    add(
      'singleton',
      `Table ${table.name} empty while every other table has two rows.`,
      buildDatabase(schema, literals, { rowCounts }),
    );
  }
  for (const table of schema) {
    const rowCounts = allTablesAt(schema, 0);
    rowCounts[table.name] = 1;
    add(
      'singleton',
      `Only table ${table.name} has one row.`,
      buildDatabase(schema, literals, { rowCounts }),
    );
  }

  // Strategy B: NULL poison.
  const priority = priorityColumnKeys(
    schema,
    literals,
    options.priorityColumns ?? [],
  );
  for (const key of priority.slice(0, 28)) {
    const located = columnByKey(schema, key);
    if (!located) continue;
    add(
      'null-poison',
      `Alternating NULL and non-NULL values in ${key}.`,
      buildDatabase(schema, literals, {
        rowCounts: allTablesAt(schema, 2),
        nullEveryOther: new Set([key]),
      }),
    );
    add(
      'null-poison',
      `All values NULL in nullable column ${key}.`,
      buildDatabase(schema, literals, {
        rowCounts: allTablesAt(schema, 2),
        nullAll: new Set([key]),
      }),
    );
  }

  // Strategy C: join fan-out and duplicate bags.
  for (const table of schema) {
    const fkColumns = table.columns.filter((column) => column.foreignKey);
    if (fkColumns.length === 0) continue;
    const rowCounts = allTablesAt(schema, 1);
    rowCounts[table.name] = 3;
    for (const column of fkColumns) {
      if (column.foreignKey) rowCounts[column.foreignKey.table] = 1;
    }
    add(
      'fanout',
      `Three ${table.name} rows pointing at one parent row (JOIN fan-out).`,
      buildDatabase(schema, literals, { rowCounts }),
    );
  }
  add(
    'duplicate-bag',
    'Duplicate non-key values within every table.',
    buildDatabase(schema, literals, {
      rowCounts: allTablesAt(schema, 2),
      duplicateNonKeyRows: true,
    }),
  );
  for (const [source, target] of tablesWithSameColumns(schema)) {
    add(
      'duplicate-bag',
      `Identical rows in ${source} and ${target} (UNION vs UNION ALL).`,
      buildDatabase(schema, literals, {
        rowCounts: allTablesAt(schema, 1),
        crossTableCopies: [[source, target]],
      }),
    );
  }

  // Strategy D: literal boundaries and unmatched keys.
  for (const table of schema) {
    for (const column of table.columns) {
      if (column.primaryKey) continue;
      const key = `${table.name}.${column.name}`;
      if (
        column.sqlType === 'INT' ||
        column.sqlType === 'DOUBLE' ||
        column.sqlType === 'DECIMAL'
      ) {
        const values: CellValue[] = [];
        if (column.nullable) values.push(null);
        for (const literal of literals.numbers) {
          values.push(literal, literal - 1, literal + 1);
        }
        values.push(0, -1, 1, 10, 100);
        if (values.length === 0) continue;
        add(
          'literal-boundary',
          `Numeric literal boundaries (including NULL) in ${key}.`,
          buildDatabase(schema, literals, {
            rowCounts: allTablesAt(schema, Math.min(4, values.length)),
            forcedValues: { [key]: values },
          }),
        );
      } else if (column.sqlType === 'VARCHAR') {
        if (literals.strings.length === 0) continue;
        const values: CellValue[] = [];
        if (column.nullable) values.push(null);
        for (const literal of literals.strings) values.push(literal);
        values.push('', 'NULL', 'unmatched');
        add(
          'literal-boundary',
          `Exact string literals and sentinels in ${key}.`,
          buildDatabase(schema, literals, {
            rowCounts: allTablesAt(schema, Math.min(4, values.length)),
            forcedValues: { [key]: values },
          }),
        );
      }
    }
  }

  for (const table of schema) {
    for (const column of table.columns) {
      if (!column.foreignKey) continue;
      const key = `${table.name}.${column.name}`;
      const rowCounts = allTablesAt(schema, 1);
      rowCounts[table.name] = 2;
      add(
        'literal-boundary',
        `Unmatched child key in ${key} (FK orphan).`,
        buildDatabase(schema, literals, {
          rowCounts,
          orphanFks: new Set([key]),
        }),
      );

      const parentName = column.foreignKey.table;
      const unmatchedParent = allTablesAt(schema, 1);
      unmatchedParent[table.name] = 0;
      unmatchedParent[parentName] = 2;
      add(
        'literal-boundary',
        `Unmatched parent rows for ${table.name}.${column.name}.`,
        buildDatabase(schema, literals, {
          rowCounts: unmatchedParent,
        }),
      );
    }
  }

  // Strategy E: seeded random relational fuzz.
  const rng = new Prng(seed);
  let attempts = 0;
  const maxAttempts = maxUniverses * 40;
  while (universesNeedMore(universes, maxUniverses) && attempts < maxAttempts) {
    attempts += 1;
    const rowCounts: Record<string, number> = {};
    for (const table of schema) rowCounts[table.name] = rng.int(0, 6);

    const nullEveryOther = new Set<string>();
    const nullAll = new Set<string>();
    const orphanFks = new Set<string>();
    const forcedValues: Record<string, CellValue[]> = {};

    for (const table of schema) {
      for (const column of table.columns) {
        if (!column.nullable) continue;
        const key = `${table.name}.${column.name}`;
        const roll = rng.next();
        if (roll < 0.16) nullEveryOther.add(key);
        else if (roll < 0.22) nullAll.add(key);
      }
      for (const column of table.columns) {
        if (!column.foreignKey) continue;
        if (rng.next() < 0.22) {
          orphanFks.add(`${table.name}.${column.name}`);
        }
      }
      if (literals.numbers.length > 0 && rng.next() < 0.25) {
        const numericColumn = table.columns.find(
          (column) =>
            !column.primaryKey &&
            (column.sqlType === 'INT' ||
              column.sqlType === 'DOUBLE' ||
              column.sqlType === 'DECIMAL'),
        );
        if (numericColumn) {
          forcedValues[`${table.name}.${numericColumn.name}`] = [
            rng.pick(literals.numbers),
            rng.pick(literals.numbers) - 1,
            rng.pick(literals.numbers) + 1,
          ];
        }
      }
      if (literals.strings.length > 0 && rng.next() < 0.25) {
        const textColumn = table.columns.find(
          (column) =>
            !column.primaryKey && column.sqlType === 'VARCHAR',
        );
        if (textColumn) {
          forcedValues[`${table.name}.${textColumn.name}`] = [
            rng.pick(literals.strings),
            rng.pick(literals.strings),
          ];
        }
      }
    }

    const sameColumnPairs = tablesWithSameColumns(schema);
    const crossTableCopies =
      sameColumnPairs.length > 0 && rng.next() < 0.25
        ? [rng.pick(sameColumnPairs)]
        : undefined;

    add(
      'random',
      'Seeded random relational fuzz.',
      buildDatabase(schema, literals, {
        rowCounts,
        nullEveryOther,
        nullAll,
        orphanFks,
        forcedValues,
        duplicateNonKeyRows: rng.next() < 0.25,
        crossTableCopies,
      }),
    );
  }

  return universes.slice(0, maxUniverses).map((universe, index) => ({
    ...universe,
    index,
  }));
}

function universesNeedMore(
  universes: readonly FuzzUniverse[],
  maxUniverses: number,
): boolean {
  return universes.length < maxUniverses;
}
