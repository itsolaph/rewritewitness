/**
 * Public types for @rewritewitness/core.
 *
 * Everything in this package is intentionally explicit: the verifier is a
 * bounded-equivalence prover, not a theorem prover, and the report types make
 * that scope visible to callers.
 */

/** Column types the parser normalizes every SQL type down to. */
export type NormalizedSqlType =
  | 'INT'
  | 'DOUBLE'
  | 'DECIMAL'
  | 'VARCHAR'
  | 'BOOLEAN'
  | 'DATE'
  | 'TIMESTAMP';

/** A foreign-key reference from one column to another table's column. */
export interface ForeignKeyRef {
  table: string;
  column: string;
}

/** A single parsed table column. */
export interface SchemaColumn {
  name: string;
  sqlType: NormalizedSqlType;
  nullable: boolean;
  primaryKey: boolean;
  foreignKey: ForeignKeyRef | null;
}

/** A parsed CREATE TABLE statement. */
export interface SchemaTable {
  name: string;
  columns: SchemaColumn[];
}

/** A single cell in a witness table. `null` is SQL NULL, not the string "NULL". */
export type CellValue = string | number | boolean | null;

/** One row of a witness table, keyed by column name. */
export type TableRow = Record<string, CellValue>;

/** A complete small database used as a counterexample universe. */
export interface WitnessDatabase {
  /** Table name -> rows. Every schema table should be present (possibly empty). */
  tables: Record<string, TableRow[]>;
}

/**
 * Why the two query outputs differ. These categories are heuristics over the
 * SQL text plus the observed diff; they are intended to point a human at the
 * likely bug, not to be a formal semantic classification.
 */
export type DivergenceCategory =
  | 'EQUIVALENT'
  | 'NULL_THREE_VALUED_LOGIC'
  | 'JOIN_FANOUT_DUPLICATION'
  | 'EMPTY_GROUP_OR_LEFT_JOIN_DROP'
  | 'BAG_DUPLICATE_MISMATCH'
  | 'AGGREGATE_NULL_MISMATCH'
  | 'ROW_VALUE_MISMATCH'
  | 'SCHEMA_COLUMN_MISMATCH'
  | 'EXECUTION_ERROR';

/** Result of comparing two query outputs as bags (or sequences). */
export interface BagDiff {
  equivalent: boolean;
  columnMismatch: boolean;
  onlyInOriginal: TableRow[];
  onlyInRewrite: TableRow[];
  /**
   * Number of distinct row keys whose multiplicity differs. For an
   * order-sensitive comparison this also counts differing positions.
   */
  countMismatches: number;
  origRowCount: number;
  rewriteRowCount: number;
  category: DivergenceCategory;
  /** True when the bags match but an order-sensitive comparison does not. */
  orderMismatch: boolean;
}

/** Median timing comparison against the real dataset. */
export interface BenchmarkResult {
  origMs: number;
  rewriteMs: number;
  /** origMs / rewriteMs. Values <= 1 mean the rewrite is not faster. */
  speedup: number;
  runs: number;
  originalRows: number;
  rewriteRows: number;
}

/** A request to prove (bounded) equivalence of two read-only queries. */
export interface VerificationRequest {
  /** CREATE TABLE statements describing the tables referenced by the queries. */
  schemaDDL: string;
  originalSql: string;
  rewriteSql: string;
  /**
   * Optional SQLite database. When present it is attached READ ONLY and both
   * queries are executed against the real data, with a median benchmark.
   */
  sqlitePath?: string;
  /** Number of synthetic universes to generate. Default 200. */
  maxUniverses?: number;
  /** Deterministic seed for the fuzzer. Default 1337. */
  seed?: number;
  /** Wall-clock budget for synthetic fuzzing in milliseconds. Default 8000. */
  budgetMs?: number;
  /**
   * Compare row order as well as bag contents. Defaults to true when a
   * top-level ORDER BY is present in either query, false otherwise.
   */
  orderSensitive?: boolean;
  /** "optimize" adds benchmark framing but uses the same verification core. */
  mode?: 'verify' | 'optimize';
  /** Timed benchmark runs per query on the real dataset. Default 3. */
  benchmarkRuns?: number;
}

/** The minimal counterexample found for a failing universe. */
export interface UniverseDivergence {
  universeIndex: number;
  strategy: string;
  diff: BagDiff;
  witness: WitnessDatabase;
  originalRowsBeforeMinimize: number;
  minimalRows: number;
  minimizationIterations: number;
  originalError: string | null;
  rewriteError: string | null;
}

/** Result of running the queries against the supplied real database. */
export interface RealDatasetReport {
  path: string;
  available: boolean;
  equivalent: boolean;
  category: DivergenceCategory;
  origRowCount: number;
  rewriteRowCount: number;
  diff: BagDiff | null;
  error: string | null;
}

export type VerificationVerdict =
  | 'EQUIVALENT_BOUNDED'
  | 'DIVERGENT'
  | 'UNSUPPORTED';

/** The complete, honest result of one verification. */
export interface VerificationReport {
  verdict: VerificationVerdict;
  equivalent: boolean;
  category: DivergenceCategory;
  mode: 'verify' | 'optimize';
  universesRun: number;
  universesRequested: number;
  divergences: number;
  firstDivergence: UniverseDivergence | null;
  realDataset: RealDatasetReport | null;
  benchmark: BenchmarkResult | null;
  warnings: string[];
  errors: string[];
  /** A short statement of exactly what was checked. */
  scopeSummary: string;
  /** Explicit reasons this is not a universal proof. */
  limitations: string[];
  /** Standalone .sql reproduction script, when a witness exists. */
  witnessSql: string | null;
  elapsedMs: number;
  seed: number;
}

/** A curated real-world SQL rewrite trap (or Optimize & Prove case). */
export interface PresetCase {
  id: string;
  title: string;
  description: string;
  mode: 'verify' | 'optimize';
  schemaDDL: string;
  originalSql: string;
  rewriteSql: string;
  /** Relative path to a real database, if this preset ships with one. */
  sqlitePath: string | null;
  /** Category the verifier should report for the buggy pair. */
  expectedCategory: DivergenceCategory;
  /** False for the optimize preset, whose rewrite is already correct. */
  expectedDivergent: boolean;
  /** A corrected pair that should verify as equivalent. */
  repairedOriginalSql: string;
  repairedRewriteSql: string;
  teachingPoint: string;
}
