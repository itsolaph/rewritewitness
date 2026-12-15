/**
 * Presentation helpers. They only format values supplied by the live API.
 */

const numberFormatter = new Intl.NumberFormat('en-US');

export function formatNumber(value: number): string {
  return numberFormatter.format(value);
}

export function formatInteger(value: number): string {
  return numberFormatter.format(Math.round(value));
}

export function formatMs(value: number): string {
  if (value > 0 && value < 1) return value.toFixed(2);
  return formatInteger(value);
}

/** Benchmark timings keep two decimals so sub-millisecond queries stay legible. */
export function formatMsPrecise(value: number): string {
  return value.toFixed(2);
}

export function divergenceCount(value: number): string {
  return `${formatNumber(value)} ${value === 1 ? 'divergence' : 'divergences'}`;
}

export function rowCount(value: number): string {
  return `${formatNumber(value)} ${value === 1 ? 'row' : 'rows'}`;
}

/**
 * Formats single-line SQL returned by models into readable multi-line SQL
 * while leaving already formatted multi-line SQL untouched.
 */
export function formatSqlForDisplay(sql: string): string {
  const trimmed = sql.trim();
  if (trimmed.length === 0 || trimmed.includes('\n') || trimmed.length <= 72) {
    return trimmed;
  }
  // Break cleanly outside single-quoted literals before major SQL clauses.
  const parts: string[] = [];
  let inQuote = false;
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "'") {
      inQuote = !inQuote;
      current += ch;
      continue;
    }
    if (!inQuote && /\s/.test(ch)) {
      const rest = trimmed.slice(i + 1);
      const clauseMatch = rest.match(
        /^(SELECT|FROM|LEFT\s+(?:OUTER\s+)?JOIN|RIGHT\s+(?:OUTER\s+)?JOIN|FULL\s+(?:OUTER\s+)?JOIN|INNER\s+JOIN|CROSS\s+JOIN|JOIN|WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|UNION\s+ALL|UNION|LIMIT)\b/i,
      );
      if (clauseMatch && current.trim().length > 0 && !current.trimEnd().endsWith('(')) {
        parts.push(current.trimEnd());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim().length > 0) parts.push(current.trim());
  return parts.join('\n');
}

export function formatTokensPerSecond(value: number): string {
  return `${value.toFixed(1)} tok/s`;
}

export function formatUsd(value: number): string {
  return `$${value.toFixed(6)}`;
}

/** Compact USD for stat tiles: trims trailing zeros but keeps real precision. */
export function formatUsdCompact(value: number): string {
  const fixed = value.toFixed(6);
  const trimmed = fixed.replace(/0+$/, '').replace(/\.$/, '');
  return `$${trimmed.length === 0 ? '0' : trimmed}`;
}

/** Friendly duration: sub-second stays in ms, longer runs read in seconds. */
export function formatDuration(value: number): string {
  if (value >= 1000) return `${(value / 1000).toFixed(1)} s`;
  return `${formatMs(value)} ms`;
}

export function formatSpeedup(value: number): string {
  return `${value.toFixed(2)}x`;
}

export function humanizeCategory(category: string): string {
  switch (category) {
    case 'EQUIVALENT':
      return 'Equivalent';
    case 'NULL_THREE_VALUED_LOGIC':
      return 'NULL three-valued logic';
    case 'JOIN_FANOUT_DUPLICATION':
      return 'Join fan-out duplication';
    case 'EMPTY_GROUP_OR_LEFT_JOIN_DROP':
      return 'Empty group or dropped left join';
    case 'BAG_DUPLICATE_MISMATCH':
      return 'Bag duplicate mismatch';
    case 'AGGREGATE_NULL_MISMATCH':
      return 'Aggregate NULL mismatch';
    case 'ROW_VALUE_MISMATCH':
      return 'Row value mismatch';
    case 'SCHEMA_COLUMN_MISMATCH':
      return 'Schema column mismatch';
    case 'EXECUTION_ERROR':
      return 'Execution error';
    default:
      return category
        .toLowerCase()
        .replace(/_/g, ' ')
        .replace(/^./, (letter) => letter.toUpperCase());
  }
}

export function humanizeStrategy(strategy: string): string {
  const spaced = strategy.replace(/[_-]+/g, ' ').trim();
  if (spaced.length === 0) return 'unspecified strategy';
  return spaced.replace(/^./, (letter) => letter.toUpperCase());
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function basename(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] ?? path;
}
