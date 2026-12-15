/**
 * Standalone witness replay.
 *
 * Boots a brand-new in-memory DuckDB instance, materializes the schema and the
 * witness rows, and executes both queries. Used by the CEGIS quick check (does
 * a candidate still fail on an accumulated witness?) and by the server's
 * /api/replay-witness endpoint (independent reproduction of a witness).
 */

import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import {
  compareQueryOutputs,
  formatSqlIdentifier,
  formatSqlLiteral,
  hasTopLevelOrderBy,
  parseSchemaDDL,
  toTableRows,
  type BagDiff,
  type DivergenceCategory,
  type NormalizedSqlType,
  type SchemaTable,
  type TableRow,
  type WitnessDatabase,
} from '@rewritewitness/core';

export interface WitnessQueryRun {
  columns: string[];
  rows: TableRow[];
  error: string | null;
}

export interface WitnessReplayReport {
  equivalent: boolean;
  category: DivergenceCategory;
  orderSensitive: boolean;
  original: WitnessQueryRun;
  rewrite: WitnessQueryRun;
  diff: BagDiff | null;
}

export interface ReplayWitnessRequest {
  schemaDDL: string;
  witness: WitnessDatabase;
  originalSql: string;
  rewriteSql: string;
  orderSensitive?: boolean;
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

async function createTables(
  conn: DuckDBConnection,
  schema: readonly SchemaTable[],
): Promise<void> {
  for (const table of schema) {
    const columns = table.columns
      .map((column) => `${quote(column.name)} ${duckDbType(column.sqlType)}`)
      .join(', ');
    await conn.run(`DROP TABLE IF EXISTS ${quote(table.name)}`);
    await conn.run(`CREATE TEMP TABLE ${quote(table.name)} (${columns})`);
  }
}

async function loadWitness(
  conn: DuckDBConnection,
  schema: readonly SchemaTable[],
  witness: WitnessDatabase,
): Promise<void> {
  for (const table of schema) {
    await conn.run(`DELETE FROM ${quote(table.name)}`);
    const rows = witness.tables[table.name] ?? [];
    if (rows.length === 0) continue;

    const columnList = table.columns.map((column) => quote(column.name)).join(', ');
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

async function runSql(conn: DuckDBConnection, sql: string): Promise<WitnessQueryRun> {
  try {
    const reader = await conn.runAndReadAll(sql);
    const columns = reader.columnNames();
    const rows = toTableRows(reader.getRows(), columns);
    return { columns, rows, error: null };
  } catch (error) {
    return { columns: [], rows: [], error: errorMessage(error) };
  }
}

/**
 * Execute `originalSql` and `rewriteSql` against the witness in a fresh DuckDB
 * instance and compare their outputs.
 */
export async function replayWitness(
  request: ReplayWitnessRequest,
): Promise<WitnessReplayReport> {
  const schema = parseSchemaDDL(request.schemaDDL);
  if (schema.length === 0) {
    throw new Error(
      'Schema DDL contains no parseable CREATE TABLE statement; cannot replay the witness.',
    );
  }

  const orderSensitive =
    request.orderSensitive ??
    (hasTopLevelOrderBy(request.originalSql) ||
      hasTopLevelOrderBy(request.rewriteSql));

  const instance = await DuckDBInstance.create(':memory:');
  try {
    const conn = await instance.connect();
    await createTables(conn, schema);
    await loadWitness(conn, schema, request.witness);

    const original = await runSql(conn, request.originalSql);
    const rewrite = await runSql(conn, request.rewriteSql);

    if (original.error !== null && rewrite.error !== null) {
      return {
        equivalent: false,
        category: 'EXECUTION_ERROR',
        orderSensitive,
        original,
        rewrite,
        diff: null,
      };
    }

    const diff = compareQueryOutputs(
      { columns: original.columns, rows: original.rows },
      { columns: rewrite.columns, rows: rewrite.rows },
      {
        orderSensitive,
        context: {
          originalSql: request.originalSql,
          rewriteSql: request.rewriteSql,
          originalError: original.error,
          rewriteError: rewrite.error,
        },
      },
    );

    return {
      equivalent: diff.equivalent,
      category: diff.category,
      orderSensitive,
      original,
      rewrite,
      diff,
    };
  } finally {
    try {
      instance.closeSync();
    } catch {
      // ignore close errors
    }
  }
}
