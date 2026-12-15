import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import {
  PRESETS,
  Prng,
  compareQueryOutputs,
  countRows,
  extractSqlLiterals,
  formatSqlLiteral,
  generateUniverses,
  getPreset,
  hasTopLevelOrderBy,
  minimizeWitness,
  parseSchemaDDL,
  renderWitnessSql,
  splitSqlStatements,
  toTableRows,
  validateReadOnlySql,
  validateSchemaDDL,
  verifySqlEquivalence,
  type WitnessDatabase,
} from '../src/index.js';

const CHINOOK_SQLITE = resolve(process.cwd(), 'fixtures/Chinook_Sqlite.sqlite');

const DIVERGENT_PRESET_IDS = PRESETS.filter(
  (preset) => preset.expectedDivergent,
).map((preset) => preset.id);

describe('schema parsing and literal extraction', () => {
  it('parses the Chinook schema with normalized types, PKs, and FKs', () => {
    const schema = parseSchemaDDL(getPreset('chinook-not-in-null').schemaDDL);
    expect(schema.map((table) => table.name)).toEqual([
      'Customer',
      'Invoice',
      'InvoiceLine',
      'Track',
    ]);

    const invoice = schema.find((table) => table.name === 'Invoice');
    expect(invoice).toBeDefined();
    const columns = invoice?.columns ?? [];
    const invoiceId = columns.find((column) => column.name === 'InvoiceId');
    const customerId = columns.find((column) => column.name === 'CustomerId');
    const total = columns.find((column) => column.name === 'Total');
    const billingState = columns.find(
      (column) => column.name === 'BillingState',
    );

    expect(invoiceId).toMatchObject({
      sqlType: 'INT',
      primaryKey: true,
      nullable: false,
    });
    expect(customerId?.foreignKey).toEqual({
      table: 'Customer',
      column: 'CustomerId',
    });
    expect(total?.sqlType).toBe('DECIMAL');
    expect(billingState?.sqlType).toBe('VARCHAR');
    expect(billingState?.nullable).toBe(true);
  });

  it('parses table-level constraints and quoted identifiers', () => {
    const schema = parseSchemaDDL(`
      CREATE TABLE "orders" (
        "id" BIGINT,
        "customer_id" INTEGER,
        "status" VARCHAR(20) NOT NULL,
        PRIMARY KEY ("id"),
        FOREIGN KEY ("customer_id") REFERENCES "customers" ("id")
      );
      CREATE TABLE customers (id INTEGER PRIMARY KEY);
    `);
    expect(schema).toHaveLength(2);
    const orders = schema[0];
    expect(orders?.name).toBe('orders');
    expect(orders?.columns[0]).toMatchObject({
      name: 'id',
      sqlType: 'INT',
      primaryKey: true,
      nullable: false,
    });
    expect(orders?.columns[1]?.foreignKey).toEqual({
      table: 'customers',
      column: 'id',
    });
    expect(orders?.columns[2]).toMatchObject({
      sqlType: 'VARCHAR',
      nullable: false,
    });
  });

  it('extracts strings, numbers, and clause identifiers from both queries', () => {
    const preset = getPreset('chinook-not-in-null');
    const literals = extractSqlLiterals(
      `${preset.originalSql}\n${preset.rewriteSql}`,
    );
    expect(literals.strings).toEqual(expect.arrayContaining(['CA', 'NY']));
    expect(literals.numbers).toContain(1);
    expect(literals.identifiers).toEqual(
      expect.arrayContaining(['i.BillingState', 'x.BillingState']),
    );
  });

  it('extracts literals from arbitrary user SQL, including signed numbers', () => {
    const literals = extractSqlLiterals(
      "SELECT * FROM t WHERE status = 'paid' AND amount > -12.5 AND id IN (3, 4)",
    );
    expect(literals.strings).toContain('paid');
    expect(literals.numbers).toEqual(expect.arrayContaining([-12.5, 3, 4]));
    expect(literals.identifiers).toEqual(
      expect.arrayContaining(['status', 'amount', 'id']),
    );
  });
});

describe('SQL literal formatting', () => {
  it('escapes strings and distinguishes NULL from the string "NULL"', () => {
    expect(formatSqlLiteral(null, 'VARCHAR')).toBe('NULL');
    expect(formatSqlLiteral('NULL', 'VARCHAR')).toBe("'NULL'");
    expect(formatSqlLiteral("O'Reilly", 'VARCHAR')).toBe("'O''Reilly'");
    expect(formatSqlLiteral('', 'VARCHAR')).toBe("''");
  });

  it('formats booleans and finite numbers by column type', () => {
    expect(formatSqlLiteral(true, 'BOOLEAN')).toBe('TRUE');
    expect(formatSqlLiteral(false, 'BOOLEAN')).toBe('FALSE');
    expect(formatSqlLiteral(42.5, 'DECIMAL')).toBe('42.5');
    expect(formatSqlLiteral(42.9, 'INT')).toBe('42');
  });

  it('rejects non-finite numbers and NUL characters', () => {
    expect(() => formatSqlLiteral(Infinity, 'DOUBLE')).toThrow();
    expect(() => formatSqlLiteral(Number.NaN, 'DOUBLE')).toThrow();
    expect(() => formatSqlLiteral('a\u0000b', 'VARCHAR')).toThrow();
  });
});

describe('fail-closed safety validation', () => {
  it('rejects DDL and DML', () => {
    expect(validateReadOnlySql('DROP TABLE Customer').ok).toBe(false);
    expect(
      validateReadOnlySql('INSERT INTO Customer (CustomerId) VALUES (1)').ok,
    ).toBe(false);
    expect(
      validateReadOnlySql('UPDATE Customer SET FirstName = \'x\'').ok,
    ).toBe(false);
    expect(validateReadOnlySql('DELETE FROM Invoice').ok).toBe(false);
    expect(validateReadOnlySql('CREATE TABLE x (a INT)').ok).toBe(false);
  });

  it('rejects ATTACH, PRAGMA, COPY, and filesystem/network functions', () => {
    expect(
      validateReadOnlySql("ATTACH 'other.db' AS other (READ_ONLY)").ok,
    ).toBe(false);
    expect(validateReadOnlySql('PRAGMA database_list').ok).toBe(false);
    expect(validateReadOnlySql("COPY (SELECT 1) TO 'out.csv'").ok).toBe(false);
    expect(
      validateReadOnlySql("SELECT * FROM read_csv('secret.csv')").ok,
    ).toBe(false);
    expect(
      validateReadOnlySql("SELECT * FROM read_parquet('secret.parquet')").ok,
    ).toBe(false);
    expect(validateReadOnlySql('SELECT getenv(\'HOME\')').ok).toBe(false);
  });

  it('rejects DuckDB replacement-scan file sources', () => {
    expect(validateReadOnlySql("SELECT * FROM '/etc/passwd'").ok).toBe(false);
    expect(validateReadOnlySql('SELECT * FROM "/tmp/secret.csv"').ok).toBe(
      false,
    );
    expect(
      validateReadOnlySql("SELECT * FROM 'https://example.com/x.csv'").ok,
    ).toBe(false);
    // A normal quoted table name is still allowed.
    expect(validateReadOnlySql('SELECT * FROM "Customer"').ok).toBe(true);
    // SQL IS [NOT] DISTINCT FROM with a string literal is a comparison operator, not a table source.
    expect(
      validateReadOnlySql(
        "SELECT id FROM customers WHERE region IS DISTINCT FROM 'EU'",
      ).ok,
    ).toBe(true);
    expect(
      validateReadOnlySql(
        "SELECT id FROM customers WHERE region IS NOT DISTINCT FROM 'EU'",
      ).ok,
    ).toBe(true);
    // Mixed valid IS DISTINCT FROM + real replacement scan must still fail closed.
    expect(
      validateReadOnlySql(
        "SELECT * FROM '/etc/passwd' WHERE region IS DISTINCT FROM 'EU'",
      ).ok,
    ).toBe(false);
  });

  it('rejects multi-statement SQL injection attempts', () => {
    const result = validateReadOnlySql(
      'SELECT 1; DROP TABLE Customer; SELECT 2',
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/Multiple statements/i);

    const result2 = validateReadOnlySql(
      'SELECT 1; ATTACH \'x.db\' AS x; SELECT * FROM x.Customer',
    );
    expect(result2.ok).toBe(false);
  });

  it('rejects a query that does not start with SELECT or WITH', () => {
    expect(validateReadOnlySql('VALUES (1), (2)').ok).toBe(false);
    expect(validateReadOnlySql('EXPLAIN SELECT 1').ok).toBe(false);
  });

  it('allows comments and literals containing forbidden keywords', () => {
    const result = validateReadOnlySql(
      "SELECT 'DROP TABLE Customer' AS note -- INSERT ATTACH\nFROM (SELECT 1 AS note) t",
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('flags nondeterministic calls as warnings', () => {
    const random = validateReadOnlySql('SELECT RANDOM() AS r');
    expect(random.ok).toBe(true);
    expect(random.warnings.join(' ')).toMatch(/Nondeterministic/i);

    const now = validateReadOnlySql('SELECT CURRENT_TIMESTAMP AS ts');
    expect(now.ok).toBe(true);
    expect(now.warnings.join(' ')).toMatch(/Nondeterministic/i);
  });

  it('accepts a safe single SELECT / WITH query', () => {
    expect(
      validateReadOnlySql(
        'WITH x AS (SELECT 1 AS a) SELECT a FROM x',
      ).ok,
    ).toBe(true);
  });

  it('validates schema DDL as CREATE TABLE only', () => {
    expect(validateSchemaDDL(getPreset('saas-left-join-where').schemaDDL).ok).toBe(true);
    expect(validateSchemaDDL('DROP TABLE Customer').ok).toBe(false);
    expect(
      validateSchemaDDL('CREATE TABLE x (a INT); DROP TABLE x').ok,
    ).toBe(false);
    expect(
      validateSchemaDDL('CREATE TABLE x AS SELECT 1 AS a').ok,
    ).toBe(false);
    expect(
      validateSchemaDDL("CREATE TABLE x (a INT DEFAULT getenv('HOME'))").ok,
    ).toBe(false);
  });

  it('allows safe referential actions inside CREATE TABLE', () => {
    const result = validateSchemaDDL(`
      CREATE TABLE customers (id INTEGER PRIMARY KEY);
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE ON UPDATE SET NULL
      );
    `);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('rejects unsupported dollar-quoted strings', () => {
    const result = validateReadOnlySql('SELECT $$hello$$ AS x');
    expect(result.ok).toBe(false);
  });

  it('fails the verifier closed on unsafe input', async () => {
    const preset = getPreset('saas-avg-null-denom');
    const report = await verifySqlEquivalence({
      schemaDDL: preset.schemaDDL,
      originalSql: preset.originalSql,
      rewriteSql: 'SELECT 1; DROP TABLE invoices',
      maxUniverses: 5,
    });
    expect(report.verdict).toBe('UNSUPPORTED');
    expect(report.equivalent).toBe(false);
    expect(report.errors.length).toBeGreaterThan(0);
  });
});

describe('PRNG determinism', () => {
  it('reproduces the same sequence for the same seed', () => {
    const left = new Prng(12345);
    const right = new Prng(12345);
    const leftValues = Array.from({ length: 20 }, () => left.next());
    const rightValues = Array.from({ length: 20 }, () => right.next());
    expect(leftValues).toEqual(rightValues);
  });

  it('shuffles deterministically without mutating the input', () => {
    const input = [1, 2, 3, 4, 5];
    const left = new Prng(7).shuffle(input);
    const right = new Prng(7).shuffle(input);
    expect(left).toEqual(right);
    expect(input).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('bag comparison', () => {
  it('treats NULL, the string "NULL", and the empty string as distinct', () => {
    const columns = ['v'];
    const nullDiff = compareQueryOutputs(
      { columns, rows: [{ v: null }] },
      { columns, rows: [{ v: 'NULL' }] },
    );
    expect(nullDiff.equivalent).toBe(false);
    expect(nullDiff.onlyInOriginal).toHaveLength(1);
    expect(nullDiff.onlyInRewrite).toHaveLength(1);

    const emptyDiff = compareQueryOutputs(
      { columns, rows: [{ v: '' }] },
      { columns, rows: [{ v: null }] },
    );
    expect(emptyDiff.equivalent).toBe(false);
  });

  it('normalizes numbers within 1e-6 tolerance', () => {
    const columns = ['v'];
    expect(
      compareQueryOutputs(
        { columns, rows: [{ v: 1.0000001 }] },
        { columns, rows: [{ v: 1.0000002 }] },
      ).equivalent,
    ).toBe(true);
    expect(
      compareQueryOutputs(
        { columns, rows: [{ v: 1.1 }] },
        { columns, rows: [{ v: 1.2 }] },
      ).equivalent,
    ).toBe(false);
  });

  it('detects bag multiplicity differences', () => {
    const columns = ['v'];
    const diff = compareQueryOutputs(
      { columns, rows: [{ v: 1 }, { v: 1 }] },
      { columns, rows: [{ v: 1 }] },
    );
    expect(diff.equivalent).toBe(false);
    expect(diff.category).toBe('BAG_DUPLICATE_MISMATCH');
    expect(diff.onlyInOriginal).toHaveLength(1);
    expect(diff.countMismatches).toBe(1);
  });

  it('detects column mismatches', () => {
    const diff = compareQueryOutputs(
      { columns: ['a'], rows: [{ a: 1 }] },
      { columns: ['b'], rows: [{ b: 1 }] },
    );
    expect(diff.equivalent).toBe(false);
    expect(diff.columnMismatch).toBe(true);
    expect(diff.category).toBe('SCHEMA_COLUMN_MISMATCH');
  });

  it('supports order-sensitive comparison when ORDER BY is present', () => {
    expect(hasTopLevelOrderBy('SELECT a FROM t ORDER BY a')).toBe(true);
    expect(
      hasTopLevelOrderBy('SELECT a FROM (SELECT a FROM t ORDER BY a) x'),
    ).toBe(false);

    const columns = ['v'];
    const diff = compareQueryOutputs(
      { columns, rows: [{ v: 1 }, { v: 2 }] },
      { columns, rows: [{ v: 2 }, { v: 1 }] },
      { orderSensitive: true },
    );
    expect(diff.equivalent).toBe(false);
    expect(diff.orderMismatch).toBe(true);
    expect(diff.category).toBe('ROW_VALUE_MISMATCH');
  });
});

describe('adversarial universe generator', () => {
  const preset = getPreset('chinook-join-fanout');
  const schema = parseSchemaDDL(preset.schemaDDL);
  const literals = extractSqlLiterals(
    `${preset.originalSql}\n${preset.rewriteSql}`,
  );

  it('is deterministic for a fixed seed', () => {
    const left = generateUniverses(schema, literals, {
      seed: 99,
      maxUniverses: 60,
    });
    const right = generateUniverses(schema, literals, {
      seed: 99,
      maxUniverses: 60,
    });
    expect(left).toEqual(right);
  });

  it('honors maxUniverses and emits every strategy', () => {
    const universes = generateUniverses(schema, literals, {
      seed: 42,
      maxUniverses: 200,
    });
    expect(universes).toHaveLength(200);
    const strategies = new Set(universes.map((universe) => universe.strategy));
    expect(strategies).toEqual(
      new Set([
        'empty',
        'singleton',
        'null-poison',
        'fanout',
        'duplicate-bag',
        'literal-boundary',
        'random',
      ]),
    );

    const small = generateUniverses(schema, literals, {
      seed: 42,
      maxUniverses: 7,
    });
    expect(small).toHaveLength(7);
  });

  it('keeps universes compact (at most 12 rows per table)', () => {
    const universes = generateUniverses(schema, literals, {
      seed: 5,
      maxUniverses: 200,
    });
    expect(universes.length).toBeGreaterThan(0);
    for (const universe of universes) {
      for (const rows of Object.values(universe.database.tables)) {
        expect(rows.length).toBeLessThanOrEqual(12);
      }
    }
  });

  it('seeds exact query literals into boundary universes', () => {
    const literalPreset = getPreset('chinook-not-in-null');
    const literalSchema = parseSchemaDDL(literalPreset.schemaDDL);
    const literalValues = extractSqlLiterals(
      `${literalPreset.originalSql}\n${literalPreset.rewriteSql}`,
    );
    const universes = generateUniverses(literalSchema, literalValues, {
      seed: 42,
      maxUniverses: 200,
    });
    const boundary = universes.filter(
      (universe) => universe.strategy === 'literal-boundary',
    );
    expect(boundary.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(boundary.map((u) => u.database));
    expect(serialized).toContain('CA');
    expect(serialized).toContain('NY');
  });
});

describe('delta minimizer', () => {
  it('reduces to a 1-minimal witness', async () => {
    const initial: WitnessDatabase = {
      tables: {
        a: Array.from({ length: 6 }, (_, index) => ({ id: index + 1, v: `v${index}` })),
        b: Array.from({ length: 6 }, (_, index) => ({ id: index + 1, v: `w${index}` })),
      },
    };
    initial.tables.a = [
      { id: 1, v: 'x' },
      ...(initial.tables.a ?? []),
    ];
    initial.tables.b = [
      { id: 1, v: 'y' },
      ...(initial.tables.b ?? []),
    ];

    const predicate = (database: WitnessDatabase): boolean => {
      const aHasX = (database.tables.a ?? []).some((row) => row.v === 'x');
      const bHasY = (database.tables.b ?? []).some((row) => row.v === 'y');
      return aHasX && bHasY;
    };

    const result = await minimizeWitness(initial, predicate);
    expect(result.minimalRows).toBe(2);
    expect(result.witness.tables.a).toEqual([{ id: 1, v: 'x' }]);
    expect(result.witness.tables.b).toEqual([{ id: 1, v: 'y' }]);

    // 1-minimality: dropping any remaining row makes the predicate false.
    for (const table of Object.keys(result.witness.tables)) {
      const rows = result.witness.tables[table] ?? [];
      for (let index = 0; index < rows.length; index += 1) {
        const candidate: WitnessDatabase = {
          tables: {
            ...result.witness.tables,
            [table]: rows.filter((_, rowIndex) => rowIndex !== index),
          },
        };
        expect(predicate(candidate)).toBe(false);
      }
    }
  });

  it('simplifies values while preserving the divergence', async () => {
    const initial: WitnessDatabase = {
      tables: {
        t: [
          { id: 1, amount: 12345.678, label: 'complicated' },
          { id: 2, amount: 999, label: 'other' },
        ],
      },
    };
    const schema = parseSchemaDDL(`
      CREATE TABLE t (id INTEGER PRIMARY KEY, amount DECIMAL(12,2), label VARCHAR);
    `);
    const predicate = (database: WitnessDatabase): boolean => {
      const rows = database.tables.t ?? [];
      return rows.length === 2 && rows[0]?.id === 1 && rows[1]?.id === 2;
    };

    const result = await minimizeWitness(initial, predicate, schema, {
      simplifyValues: true,
    });
    expect(result.minimalRows).toBe(2);
    expect(result.valueSimplifications).toBeGreaterThan(0);
    expect(result.witness.tables.t?.[0]?.amount).toBeNull();
    expect(result.witness.tables.t?.[0]?.label).toBeNull();
  });
});

describe('curated trap detection', () => {
  it('contains the six divergent traps and one optimize case', () => {
    expect(PRESETS).toHaveLength(7);
    expect(DIVERGENT_PRESET_IDS).toHaveLength(6);
    expect(getPreset('chinook-optimize-slow').expectedDivergent).toBe(false);
  });

  for (const preset of PRESETS.filter((candidate) => candidate.expectedDivergent)) {
    it(
      `detects and minimizes ${preset.id} to <= 5 rows`,
      async () => {
        const report = await verifySqlEquivalence({
          schemaDDL: preset.schemaDDL,
          originalSql: preset.originalSql,
          rewriteSql: preset.rewriteSql,
          maxUniverses: 200,
          seed: 42,
          budgetMs: 30_000,
        });

        expect(report.verdict).toBe('DIVERGENT');
        expect(report.equivalent).toBe(false);
        expect(report.category).toBe(preset.expectedCategory);
        expect(report.firstDivergence).not.toBeNull();
        expect(report.firstDivergence?.minimalRows).toBeLessThanOrEqual(5);
        expect(report.firstDivergence?.minimalRows).toBeGreaterThan(0);
        expect(report.firstDivergence?.minimalRows).toBeLessThanOrEqual(
          report.firstDivergence?.originalRowsBeforeMinimize ?? 0,
        );
        expect(report.witnessSql).toContain('-- RewriteWitness minimal counterexample');
        expect(report.scopeSummary).toMatch(/bounded|Divergence/i);
        expect(report.limitations.length).toBeGreaterThan(0);
      },
      120_000,
    );
  }

  for (const preset of PRESETS) {
    it(
      `proves the repaired ${preset.id} equivalent across 200 universes`,
      async () => {
        const report = await verifySqlEquivalence({
          schemaDDL: preset.schemaDDL,
          originalSql: preset.repairedOriginalSql,
          rewriteSql: preset.repairedRewriteSql,
          maxUniverses: 200,
          seed: 42,
          budgetMs: 30_000,
          mode: preset.mode,
        });

        expect(report.verdict).toBe('EQUIVALENT_BOUNDED');
        expect(report.equivalent).toBe(true);
        expect(report.category).toBe('EQUIVALENT');
        expect(report.divergences).toBe(0);
        expect(report.universesRun).toBe(200);
        expect(report.firstDivergence).toBeNull();
        expect(report.witnessSql).toBeNull();
      },
      120_000,
    );
  }
});

describe('real Chinook dataset integration', () => {
  it('requires the bundled SQLite fixture', () => {
    expect(existsSync(CHINOOK_SQLITE)).toBe(true);
  });

  it(
    'detects the NOT IN NULL trap on the real database',
    async () => {
      const preset = getPreset('chinook-not-in-null');
      const report = await verifySqlEquivalence({
        schemaDDL: preset.schemaDDL,
        originalSql: preset.originalSql,
        rewriteSql: preset.rewriteSql,
        sqlitePath: CHINOOK_SQLITE,
        maxUniverses: 50,
        seed: 7,
        budgetMs: 30_000,
      });

      expect(report.verdict).toBe('DIVERGENT');
      expect(report.realDataset).not.toBeNull();
      expect(report.realDataset?.available).toBe(true);
      expect(report.realDataset?.equivalent).toBe(false);
      expect(report.realDataset?.category).toBe('NULL_THREE_VALUED_LOGIC');
      expect(report.realDataset?.origRowCount).toBeGreaterThan(
        report.realDataset?.rewriteRowCount ?? 0,
      );
      // 202 real Chinook invoices have NULL BillingState.
      expect(report.realDataset?.origRowCount ?? 0).toBeGreaterThanOrEqual(202);
      expect(report.benchmark).not.toBeNull();
      expect(report.benchmark?.runs).toBe(3);
    },
    120_000,
  );

  it(
    'detects invoice fan-out on the real database',
    async () => {
      const preset = getPreset('chinook-join-fanout');
      const report = await verifySqlEquivalence({
        schemaDDL: preset.schemaDDL,
        originalSql: preset.originalSql,
        rewriteSql: preset.rewriteSql,
        sqlitePath: CHINOOK_SQLITE,
        maxUniverses: 50,
        seed: 7,
        budgetMs: 30_000,
      });

      expect(report.verdict).toBe('DIVERGENT');
      expect(report.realDataset?.available).toBe(true);
      expect(report.realDataset?.equivalent).toBe(false);
      expect(report.realDataset?.category).toBe('JOIN_FANOUT_DUPLICATION');
      expect(report.realDataset?.origRowCount).toBe(59);
      expect(report.realDataset?.rewriteRowCount).toBe(59);
      expect(report.realDataset?.diff?.onlyInRewrite.length).toBeGreaterThan(0);
    },
    120_000,
  );

  it(
    'proves the Optimize & Prove rewrite on the real database and benchmarks it',
    async () => {
      const preset = getPreset('chinook-optimize-slow');
      const report = await verifySqlEquivalence({
        schemaDDL: preset.schemaDDL,
        originalSql: preset.originalSql,
        rewriteSql: preset.rewriteSql,
        sqlitePath: CHINOOK_SQLITE,
        maxUniverses: 200,
        seed: 42,
        budgetMs: 30_000,
        mode: 'optimize',
      });

      expect(report.verdict).toBe('EQUIVALENT_BOUNDED');
      expect(report.equivalent).toBe(true);
      expect(report.realDataset?.equivalent).toBe(true);
      expect(report.realDataset?.origRowCount).toBe(59);
      expect(report.benchmark).not.toBeNull();
      expect(report.benchmark?.runs).toBe(3);
      expect(report.benchmark?.speedup).toBeGreaterThan(0);
      expect(report.limitations.join(' ')).toMatch(/wall-clock/i);
    },
    120_000,
  );
});

describe('standalone witness.sql', () => {
  it(
    'executes in a fresh DuckDB instance and reproduces the divergence',
    async () => {
      const preset = getPreset('chinook-not-in-null');
      const report = await verifySqlEquivalence({
        schemaDDL: preset.schemaDDL,
        originalSql: preset.originalSql,
        rewriteSql: preset.rewriteSql,
        maxUniverses: 50,
        seed: 42,
        budgetMs: 30_000,
      });

      expect(report.verdict).toBe('DIVERGENT');
      expect(report.witnessSql).not.toBeNull();
      expect(countRows(report.firstDivergence?.witness ?? { tables: {} })).toBeLessThanOrEqual(5);

      const script = report.witnessSql ?? '';
      const statements = splitSqlStatements(script);
      expect(statements.length).toBeGreaterThan(0);

      const setup = statements.filter(
        (statement) => !/^\s*(?:SELECT|WITH)\b/i.test(statement),
      );
      expect(setup.length).toBeGreaterThan(0);

      const instance = await DuckDBInstance.create(':memory:');
      const conn = await instance.connect();
      try {
        for (const statement of setup) {
          await conn.run(statement);
        }

        const originalReader = await conn.runAndReadAll(preset.originalSql);
        const rewriteReader = await conn.runAndReadAll(preset.rewriteSql);
        const original = {
          columns: originalReader.columnNames(),
          rows: toTableRows(originalReader.getRows(), originalReader.columnNames()),
        };
        const rewrite = {
          columns: rewriteReader.columnNames(),
          rows: toTableRows(rewriteReader.getRows(), rewriteReader.columnNames()),
        };

        const diff = compareQueryOutputs(original, rewrite, {
          context: {
            originalSql: preset.originalSql,
            rewriteSql: preset.rewriteSql,
          },
        });
        expect(diff.equivalent).toBe(false);
        expect(diff.category).toBe('NULL_THREE_VALUED_LOGIC');
        expect(diff.origRowCount).toBeGreaterThan(0);
        expect(diff.rewriteRowCount).toBe(0);
      } finally {
        conn.closeSync();
        instance.closeSync();
      }
    },
    120_000,
  );

  it('renders a script with DDL, INSERTs, and both queries', () => {
    const preset = getPreset('saas-avg-null-denom');
    const witness: WitnessDatabase = {
      tables: {
        invoices: [
          { id: 1, customer_id: 1, amount: null, status: 'paid' },
          { id: 2, customer_id: 1, amount: 10, status: 'paid' },
        ],
      },
    };
    const script = renderWitnessSql(
      preset.schemaDDL,
      witness,
      preset.originalSql,
      preset.rewriteSql,
    );
    expect(script).toContain('CREATE TABLE "invoices"');
    expect(script).toContain('INSERT INTO "invoices"');
    expect(script).toContain('-- ===== ORIGINAL QUERY =====');
    expect(script).toContain('-- ===== REWRITTEN QUERY =====');
    expect(script).toContain('AVG(amount)');
    expect(script).toContain('NULL');
  });
});

describe('report honesty', () => {
  it('never claims universal proof and reports bounded scope', async () => {
    const preset = getPreset('saas-count-star-empty');
    const report = await verifySqlEquivalence({
      schemaDDL: preset.schemaDDL,
      originalSql: preset.repairedOriginalSql,
      rewriteSql: preset.repairedRewriteSql,
      maxUniverses: 20,
      seed: 3,
    });
    expect(report.verdict).toBe('EQUIVALENT_BOUNDED');
    expect(report.scopeSummary).toMatch(/bounded/i);
    expect(report.limitations.join(' ')).toMatch(/not a universal proof|not every possible database/i);
    expect(report.universesRequested).toBe(20);
    expect(report.universesRun).toBeLessThanOrEqual(20);
    expect(report.elapsedMs).toBeGreaterThan(0);
  });

  it('classifies a rewrite that cannot execute as EXECUTION_ERROR', async () => {
    const report = await verifySqlEquivalence({
      schemaDDL: 'CREATE TABLE t (a INTEGER);',
      originalSql: 'SELECT a FROM t',
      rewriteSql: 'SELECT missing_column FROM t',
      maxUniverses: 5,
      seed: 1,
    });
    expect(report.verdict).toBe('DIVERGENT');
    expect(report.category).toBe('EXECUTION_ERROR');
    expect(report.firstDivergence?.rewriteError).toBeTruthy();
  });

  it('reports warnings for nondeterministic SQL', async () => {
    const report = await verifySqlEquivalence({
      schemaDDL: 'CREATE TABLE t (a INTEGER);',
      originalSql: 'SELECT RANDOM() AS r FROM t',
      rewriteSql: 'SELECT RANDOM() AS r FROM t',
      maxUniverses: 5,
      seed: 1,
    });
    expect(report.warnings.join(' ')).toMatch(/Nondeterministic/i);
    expect(report.limitations.join(' ')).toMatch(/Nondeterministic/i);
  });
});
