/**
 * Fail-closed SQL safety validation.
 *
 * The verifier executes user-supplied SQL inside DuckDB. This module is the
 * only gate between untrusted SQL and the engine, so every ambiguity is
 * resolved by rejecting the input. Comments, single-quoted literals, and
 * double-quoted identifiers are masked before keyword/function checks so that
 * harmless text such as `SELECT 'DROP TABLE'` is not rejected, while a real
 * `DROP TABLE` statement is.
 */

export interface SafetyResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /** The single statement with comments stripped (read-only validator only). */
  normalizedSql: string;
  /** All statements with comments stripped and empty statements removed. */
  statements: string[];
}

interface MaskedSql {
  masked: string;
  issues: string[];
}

const FORBIDDEN_STATEMENT_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'CREATE',
  'ATTACH',
  'DETACH',
  'COPY',
  'EXPORT',
  'IMPORT',
  'PRAGMA',
  'CALL',
  'LOAD',
  'INSTALL',
  'SET',
  'VACUUM',
  'TRUNCATE',
  'MERGE',
  'GRANT',
  'REVOKE',
  'CHECKPOINT',
  'USE',
  'TRANSACTION',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'INTO',
] as const;

// DELETE / UPDATE / SET are intentionally absent: inside a CREATE TABLE they
// can only appear in referential actions such as `ON DELETE SET NULL`, which
// are safe. Every DDL statement must still begin with CREATE TABLE, so a
// standalone DML statement cannot slip through.
const FORBIDDEN_DDL_KEYWORDS = [
  'INSERT',
  'DROP',
  'ALTER',
  'ATTACH',
  'DETACH',
  'COPY',
  'EXPORT',
  'IMPORT',
  'PRAGMA',
  'CALL',
  'LOAD',
  'INSTALL',
  'VACUUM',
  'TRUNCATE',
  'MERGE',
  'GRANT',
  'REVOKE',
  'CHECKPOINT',
  'INTO',
  'SELECT',
] as const;

const FORBIDDEN_FUNCTIONS = [
  'read_csv',
  'read_csv_auto',
  'read_parquet',
  'parquet_scan',
  'read_json',
  'read_json_auto',
  'read_ndjson',
  'read_ndjson_auto',
  'read_text',
  'read_blob',
  'read_xlsx',
  'glob',
  'httpfs',
  'getenv',
  'sqlite_scan',
  'sqlite_attach',
  'postgres_scan',
  'mysql_scan',
  'delta_scan',
  'iceberg_scan',
  'st_read',
  'load_extension',
  'install_extension',
  'query',
  'query_table',
] as const;

const NONDETERMINISTIC_FUNCTIONS = [
  'random',
  'uuid',
  'gen_random_uuid',
  'now',
  'current_timestamp',
  'current_date',
  'current_time',
  'localtimestamp',
  'localtime',
  'today',
  'txid_current',
  'nextval',
  'currval',
] as const;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function keywordPattern(words: readonly string[]): RegExp {
  return new RegExp(`\\b(?:${words.map(escapeRegExp).join('|')})\\b`, 'i');
}

const FORBIDDEN_STATEMENT_RE = keywordPattern(FORBIDDEN_STATEMENT_KEYWORDS);
const FORBIDDEN_DDL_RE = keywordPattern(FORBIDDEN_DDL_KEYWORDS);
const FORBIDDEN_FUNCTION_RE = new RegExp(
  `\\b(?:${FORBIDDEN_FUNCTIONS.map(escapeRegExp).join('|')})\\s*\\(`,
  'i',
);
const NONDETERMINISTIC_CALL_RE = new RegExp(
  `\\b(?:${NONDETERMINISTIC_FUNCTIONS.map(escapeRegExp).join('|')})\\s*\\(`,
  'i',
);
const NONDETERMINISTIC_BARE_RE = new RegExp(
  `\\b(?:${NONDETERMINISTIC_FUNCTIONS.filter((name) => !name.includes('_')).join('|')}|current_timestamp|current_date|current_time|localtimestamp|localtime)\\b`,
  'i',
);

/**
 * Mask comments, string literals, and quoted identifiers.
 *
 * The output preserves token boundaries but removes all content that could
 * contain a misleading keyword. Unterminated constructs are reported as issues
 * and therefore fail closed.
 */
export function maskSql(sql: string): MaskedSql {
  const out: string[] = [];
  const issues: string[] = [];
  let i = 0;
  let state: 'normal' | 'single' | 'double' | 'line' | 'block' = 'normal';

  while (i < sql.length) {
    const ch = sql[i] ?? '';
    const next = sql[i + 1] ?? '';

    if (state === 'line') {
      if (ch === '\n') {
        out.push('\n');
        state = 'normal';
      }
      i += 1;
      continue;
    }

    if (state === 'block') {
      if (ch === '*' && next === '/') {
        out.push(' ');
        state = 'normal';
        i += 2;
      } else {
        if (ch === '\n') out.push('\n');
        i += 1;
      }
      continue;
    }

    if (state === 'single') {
      if (ch === "'") {
        if (next === "'") {
          i += 2;
          continue;
        }
        out.push("'");
        state = 'normal';
        i += 1;
        continue;
      }
      if (ch === '\n') out.push('\n');
      i += 1;
      continue;
    }

    if (state === 'double') {
      if (ch === '"') {
        if (next === '"') {
          i += 2;
          continue;
        }
        out.push('"');
        state = 'normal';
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    // normal state
    if (ch === '-' && next === '-') {
      state = 'line';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'block';
      i += 2;
      continue;
    }
    if (ch === "'") {
      out.push("'");
      state = 'single';
      i += 1;
      continue;
    }
    if (ch === '"') {
      out.push('"');
      state = 'double';
      i += 1;
      continue;
    }
    if (ch === '$') {
      const rest = sql.slice(i);
      const dollar = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(rest);
      if (dollar) {
        issues.push(
          'Dollar-quoted string literals are not supported by the safety validator.',
        );
        i += dollar[0].length;
        continue;
      }
    }
    out.push(ch);
    i += 1;
  }

  if (state === 'single') {
    issues.push('Unterminated single-quoted string literal.');
  } else if (state === 'double') {
    issues.push('Unterminated double-quoted identifier.');
  } else if (state === 'block') {
    issues.push('Unterminated block comment.');
  }

  return { masked: out.join(''), issues };
}

/**
 * Split SQL into statements on top-level semicolons. Comments are removed;
 * string literals and quoted identifiers are preserved, so a semicolon inside
 * a literal does not split the statement.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  const current: string[] = [];
  let i = 0;
  let state: 'normal' | 'single' | 'double' | 'line' | 'block' = 'normal';

  const push = (): void => {
    const statement = current.join('').trim();
    if (statement.length > 0) statements.push(statement);
    current.length = 0;
  };

  while (i < sql.length) {
    const ch = sql[i] ?? '';
    const next = sql[i + 1] ?? '';

    if (state === 'line') {
      if (ch === '\n') {
        current.push('\n');
        state = 'normal';
      }
      i += 1;
      continue;
    }

    if (state === 'block') {
      if (ch === '*' && next === '/') {
        current.push(' ');
        state = 'normal';
        i += 2;
      } else {
        if (ch === '\n') current.push('\n');
        i += 1;
      }
      continue;
    }

    if (state === 'single') {
      current.push(ch);
      if (ch === "'") {
        if (next === "'") {
          current.push(next);
          i += 2;
          continue;
        }
        state = 'normal';
      }
      i += 1;
      continue;
    }

    if (state === 'double') {
      current.push(ch);
      if (ch === '"') {
        if (next === '"') {
          current.push(next);
          i += 2;
          continue;
        }
        state = 'normal';
      }
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      state = 'line';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'block';
      i += 2;
      continue;
    }
    if (ch === "'") {
      current.push(ch);
      state = 'single';
      i += 1;
      continue;
    }
    if (ch === '"') {
      current.push(ch);
      state = 'double';
      i += 1;
      continue;
    }
    if (ch === ';') {
      push();
      i += 1;
      continue;
    }
    current.push(ch);
    i += 1;
  }

  push();
  return statements;
}

const BARE_TABLE_SOURCE_RE =
  /\b(?:FROM|JOIN)\s*(?:'((?:[^']|'')*)'|"((?:[^"]|"")*)"|`([^`]*)`|\[([^\]]*)\])/gi;
const FILE_PATH_EXTENSION_RE =
  /\.(?:csv|tsv|parquet|json|jsonl|ndjson|xlsx|xls|db|sqlite|sqlite3|duckdb|txt|gz|zst|bz2)$/i;

function looksLikeFilePath(value: string): boolean {
  return (
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('~') ||
    value.includes(':') ||
    FILE_PATH_EXTENSION_RE.test(value)
  );
}

/**
 * DuckDB performs replacement scans for `FROM 'file.csv'` and for quoted
 * identifiers that look like paths. Reject both forms before execution.
 */
const DISTINCT_FROM_PREFIX_RE = /\bIS(?:\s+NOT)?\s+DISTINCT\s+$/i;

function checkBareTableSources(statement: string): string[] {
  const errors: string[] = [];
  const pattern = new RegExp(BARE_TABLE_SOURCE_RE.source, 'gi');
  let match = pattern.exec(statement);
  while (match) {
    // SQL `x IS [NOT] DISTINCT FROM 'lit'` is a comparison operator, not a table source.
    const prefix = statement.slice(0, match.index);
    if (/^FROM\b/i.test(match[0]) && DISTINCT_FROM_PREFIX_RE.test(prefix)) {
      match = pattern.exec(statement);
      continue;
    }
    const singleQuoted = match[1];
    const quotedIdentifier = match[2] ?? match[3] ?? match[4];
    if (singleQuoted !== undefined) {
      errors.push(
        `Bare string table source "${singleQuoted}" is not allowed; DuckDB replacement scans can read files.`,
      );
    } else if (quotedIdentifier !== undefined && looksLikeFilePath(quotedIdentifier)) {
      errors.push(
        `Quoted table source "${quotedIdentifier}" looks like a file path; filesystem access is not allowed.`,
      );
    }
    match = pattern.exec(statement);
  }
  return errors;
}

function checkBalancedParens(masked: string): string | null {
  let depth = 0;
  for (const ch of masked) {
    if (ch === '(') depth += 1;
    if (ch === ')') {
      depth -= 1;
      if (depth < 0) return 'Unbalanced parentheses: unexpected ")".';
    }
  }
  if (depth !== 0) return 'Unbalanced parentheses: missing ")".';
  return null;
}

/**
 * Validate a query as a single read-only SELECT / WITH...SELECT statement.
 *
 * Rejects DDL, DML, ATTACH/COPY/PRAGMA, filesystem/network functions, and
 * multi-statement input. Nondeterministic calls are reported as warnings
 * because equivalence over them cannot be reproducible.
 */
export function validateReadOnlySql(sql: string): SafetyResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (sql.trim().length === 0) {
    return {
      ok: false,
      errors: ['SQL is empty.'],
      warnings,
      normalizedSql: '',
      statements: [],
    };
  }

  const { masked, issues } = maskSql(sql);
  errors.push(...issues);

  const statements = splitSqlStatements(sql);
  if (statements.length === 0) {
    errors.push('SQL contains no executable statement.');
  }
  if (statements.length > 1) {
    errors.push(
      `Multiple statements are not allowed (found ${statements.length}); submit exactly one read-only SELECT.`,
    );
  }

  const maskedStatements = splitSqlStatements(masked);
  for (let index = 0; index < maskedStatements.length; index += 1) {
    const statement = maskedStatements[index];
    if (statement === undefined) continue;
    const label = `Statement ${index + 1}`;

    if (!/^\s*(?:SELECT|WITH)\b/i.test(statement)) {
      errors.push(
        `${label} must begin with SELECT or WITH; got "${statement.slice(0, 40)}".`,
      );
      continue;
    }
    if (/^\s*WITH\b/i.test(statement) && !/\bSELECT\b/i.test(statement)) {
      errors.push(`${label} is a WITH clause without a SELECT.`);
    }

    const forbidden = FORBIDDEN_STATEMENT_RE.exec(statement);
    if (forbidden) {
      errors.push(
        `${label} contains forbidden keyword "${forbidden[0].toUpperCase()}".`,
      );
    }

    const forbiddenFunction = FORBIDDEN_FUNCTION_RE.exec(statement);
    if (forbiddenFunction) {
      errors.push(
        `${label} calls forbidden filesystem/network function "${forbiddenFunction[0]}".`,
      );
    }

    for (const sourceError of checkBareTableSources(statements[index] ?? '')) {
      errors.push(`${label}: ${sourceError}`);
    }

    const parenIssue = checkBalancedParens(statement);
    if (parenIssue) errors.push(`${label}: ${parenIssue}`);

    const nondeterministic =
      NONDETERMINISTIC_CALL_RE.exec(statement) ??
      NONDETERMINISTIC_BARE_RE.exec(statement);
    if (nondeterministic) {
      warnings.push(
        `Nondeterministic call "${nondeterministic[0].trim()}" detected. Equivalence is not reproducible for this query; results may vary between runs.`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    normalizedSql: statements[0] ?? '',
    statements,
  };
}

/**
 * Validate schema DDL as a sequence of safe CREATE TABLE statements.
 *
 * Only CREATE TABLE (optionally TEMP/TEMPORARY and IF NOT EXISTS) is allowed.
 * CTAS, constraints with subqueries, and every non-DDL keyword are rejected.
 */
export function validateSchemaDDL(ddl: string): SafetyResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (ddl.trim().length === 0) {
    return {
      ok: false,
      errors: ['Schema DDL is empty.'],
      warnings,
      normalizedSql: '',
      statements: [],
    };
  }

  const { masked, issues } = maskSql(ddl);
  errors.push(...issues);

  const statements = splitSqlStatements(ddl);
  if (statements.length === 0) {
    errors.push('Schema DDL contains no executable statement.');
  }

  const maskedStatements = splitSqlStatements(masked);
  for (let index = 0; index < maskedStatements.length; index += 1) {
    const statement = maskedStatements[index];
    if (statement === undefined) continue;
    const label = `DDL statement ${index + 1}`;

    if (
      !/^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i.test(
        statement,
      )
    ) {
      errors.push(
        `${label} is not a CREATE TABLE statement; only safe CREATE TABLE DDL is allowed.`,
      );
      continue;
    }

    if (!statement.includes('(')) {
      errors.push(`${label} has no column list.`);
    }

    const forbidden = FORBIDDEN_DDL_RE.exec(
      statement.replace(
        /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i,
        '',
      ),
    );
    if (forbidden) {
      errors.push(
        `${label} contains forbidden keyword "${forbidden[0].toUpperCase()}".`,
      );
    }

    if (/\bAS\s+SELECT\b/i.test(statement)) {
      errors.push(`${label} uses CREATE TABLE ... AS SELECT, which is not allowed.`);
    }

    const forbiddenFunction = FORBIDDEN_FUNCTION_RE.exec(statement);
    if (forbiddenFunction) {
      errors.push(
        `${label} calls forbidden filesystem/network function "${forbiddenFunction[0]}".`,
      );
    }

    const parenIssue = checkBalancedParens(statement);
    if (parenIssue) errors.push(`${label}: ${parenIssue}`);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    normalizedSql: statements.join(';\n'),
    statements,
  };
}
