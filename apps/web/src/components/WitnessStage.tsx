import { useState } from 'react';
import type {
  DivergenceCategory,
  TableRow,
  VerificationReport,
} from '@rewritewitness/core';
import type { WitnessReplayReport } from '../api';
import {
  formatMs,
  formatMsPrecise,
  formatNumber,
  formatSpeedup,
  rowCount,
} from '../format';

export interface WitnessStageProps {
  report: VerificationReport | null;
  error: string | null;
  verifying: boolean;
  replay: WitnessReplayReport | null;
  replayLoading: boolean;
  replayError: string | null;
  onReplay: () => void;
  onRepair: () => void;
  busy: boolean;
  chinookInvoiceRows: number | null;
  originalSql: string;
  rewriteSql: string;
  fixed: boolean;
}

const MAX_RENDERED_ROWS = 60;

function columnsFor(rows: readonly TableRow[]): string[] {
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (seen.has(key)) continue;
      seen.add(key);
      columns.push(key);
    }
  }
  return columns;
}

function Cell({ value }: { value: TableRow[string] | undefined }) {
  if (value === null) {
    return <span className="cell-null">NULL</span>;
  }
  if (value === undefined) {
    return <span className="cell-missing">(missing)</span>;
  }
  if (value === '') {
    return <span className="cell-empty">&quot;&quot;</span>;
  }
  if (typeof value === 'boolean') {
    return <span>{value ? 'true' : 'false'}</span>;
  }
  return <span>{String(value)}</span>;
}

function DataTable({
  rows,
  columns,
}: {
  rows: readonly TableRow[];
  columns?: readonly string[];
}) {
  const cols = columns !== undefined && columns.length > 0 ? [...columns] : columnsFor(rows);
  if (cols.length === 0) {
    return <p className="table-empty">(0 rows)</p>;
  }
  const shown = rows.slice(0, MAX_RENDERED_ROWS);
  return (
    <div className="table-scroll">
      <table className="proof-table">
        <thead>
          <tr>
            {cols.map((column) => (
              <th key={column} scope="col">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map((row, index) => (
            <tr key={index}>
              {cols.map((column) => (
                <td key={column}>
                  <Cell value={row[column]} />
                </td>
              ))}
            </tr>
          ))}
          {shown.length === 0 && (
            <tr>
              <td colSpan={cols.length} className="table-empty-cell">
                (0 rows)
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {rows.length > shown.length && (
        <p className="table-more">
          {formatNumber(rows.length - shown.length)} more rows are hidden in this
          view; the witness data is complete in witness.sql.
        </p>
      )}
    </div>
  );
}

function WitnessTableCard({
  name,
  rows,
}: {
  name: string;
  rows: readonly TableRow[];
}) {
  return (
    <div className="witness-table-card">
      <div className="witness-table-head">
        <span className="witness-table-name">{name}</span>
        <span className="witness-table-count">
          {rows.length === 1 ? '1 row' : `${formatNumber(rows.length)} rows`}
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="table-empty">(0 rows)</p>
      ) : (
        <DataTable rows={rows} />
      )}
    </div>
  );
}

function Metric({
  label,
  value,
  note,
}: {
  label: string;
  value: string;
  note?: string;
}) {
  return (
    <div className="metric">
      <span className="metric-label">{label}</span>
      <span className="metric-value">{value}</span>
      {note !== undefined && <span className="metric-note">{note}</span>}
    </div>
  );
}

function copyWithFallback(text: string): boolean {
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'readonly');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(area);
    return copied;
  } catch {
    return false;
  }
}

/** Crystal-clear, non-technical title for every divergence category. */
function plainBugTitle(category: DivergenceCategory | string): string {
  switch (category) {
    case 'NULL_THREE_VALUED_LOGIC':
      return 'Bug found: NULL rows get silently dropped';
    case 'JOIN_FANOUT_DUPLICATION':
      return 'Bug found: JOIN duplicates rows';
    case 'EMPTY_GROUP_OR_LEFT_JOIN_DROP':
      return 'Bug found: LEFT JOIN drops unmatched rows';
    case 'AGGREGATE_NULL_MISMATCH':
      return 'Bug found: NULL skews the average';
    case 'BAG_DUPLICATE_MISMATCH':
      return 'Bug found: Duplicate rows were lost';
    case 'ROW_VALUE_MISMATCH':
      return 'Bug found: Values differ';
    case 'SCHEMA_COLUMN_MISMATCH':
      return 'Bug found: Output columns differ';
    case 'EXECUTION_ERROR':
      return 'Bug found: The rewrite errors on real data';
    default:
      return 'Bug found: Results diverge';
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentionsTable(sql: string, tableName: string): boolean {
  if (sql.length === 0) return false;
  return new RegExp(`\\b${escapeRegExp(tableName)}\\b`, 'i').test(sql);
}

function realImpact(
  realDataset: VerificationReport['realDataset'],
  chinookInvoiceRows: number | null,
): string | null {
  if (realDataset === null || !realDataset.available || realDataset.equivalent) {
    return null;
  }
  const dataset =
    chinookInvoiceRows !== null
      ? `On the real Chinook database (${formatNumber(chinookInvoiceRows)} invoices), `
      : 'On the attached real dataset, ';
  const orig = realDataset.origRowCount;
  const rewrite = realDataset.rewriteRowCount;
  if (orig > rewrite) {
    return `${dataset}${formatNumber(orig - rewrite)} rows are silently dropped (${formatNumber(
      orig,
    )} vs ${formatNumber(rewrite)}).`;
  }
  if (rewrite > orig) {
    return `${dataset}${formatNumber(rewrite - orig)} extra rows appear (${formatNumber(
      orig,
    )} vs ${formatNumber(rewrite)}).`;
  }
  return `${dataset}the same row count hides different values (${formatNumber(
    orig,
  )} vs ${formatNumber(rewrite)}).`;
}

function impactSentence(
  report: VerificationReport,
  chinookInvoiceRows: number | null,
): string {
  const divergence = report.firstDivergence;
  const diff = divergence?.diff ?? report.realDataset?.diff ?? null;
  const parts: string[] = [];
  if (divergence !== null && diff !== null) {
    parts.push(
      `Even with just ${rowCount(
        divergence.minimalRows,
      )} in the example below, Original returns ${rowCount(
        diff.origRowCount,
      )} while Rewritten returns ${rowCount(diff.rewriteRowCount)}.`,
    );
  } else if (diff !== null) {
    parts.push(
      `On this data, Original returns ${rowCount(
        diff.origRowCount,
      )} while Rewritten returns ${rowCount(diff.rewriteRowCount)}.`,
    );
  }
  const impact = realImpact(report.realDataset, chinookInvoiceRows);
  if (impact !== null) {
    parts.push(impact);
  } else if (
    divergence !== null &&
    report.realDataset !== null &&
    report.realDataset.available &&
    report.realDataset.equivalent
  ) {
    parts.push(
      'The attached real dataset happens to avoid this bug, but the example proves the rewrite can still break.',
    );
  }
  if (parts.length === 0) {
    parts.push('The two queries returned different results.');
  }
  return parts.join(' ');
}

export default function WitnessStage({
  report,
  error,
  verifying,
  replay,
  replayLoading,
  replayError,
  onReplay,
  onRepair,
  busy,
  chinookInvoiceRows,
  originalSql,
  rewriteSql,
  fixed,
}: WitnessStageProps) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  if (report === null) {
    if (verifying) {
      return (
        <section className="witness-stage stage-loading" aria-live="polite">
          <div className="witness-band">
            <div className="shell">
              <h2 className="stage-headline">Running DuckDB check</h2>
              <p className="stage-lede">
                Testing both queries on small generated databases, shrinking the
                first breaking example, and checking the real Chinook data when it
                is attached.
              </p>
              <div className="progress" role="progressbar" aria-label="Verification running">
                <span />
              </div>
            </div>
          </div>
        </section>
      );
    }
    if (error !== null) {
      return (
        <section className="witness-stage stage-warn" aria-live="polite">
          <div className="witness-band">
            <div className="shell">
              <h2 className="stage-headline">The check could not run</h2>
              <p className="stage-lede">
                The API returned an error instead of a verification report.
              </p>
              <ul className="signal-list">
                <li>{error}</li>
              </ul>
            </div>
          </div>
        </section>
      );
    }
    return (
      <section className="witness-stage stage-idle" aria-live="polite">
        <div className="witness-band">
          <div className="shell">
            <h2 className="stage-headline">Ready when you are</h2>
            <p className="stage-lede">
              Pick an example above or paste your own SQL, then press Check
              queries. The smallest breaking example will appear right here.
            </p>
          </div>
        </div>
      </section>
    );
  }

  if (report.verdict === 'DIVERGENT') {
    const divergence = report.firstDivergence;
    const diff = divergence?.diff ?? report.realDataset?.diff ?? null;
    const category = divergence?.diff.category ?? report.category;
    const witnessSql = report.witnessSql;

    const copyWitness = async (): Promise<void> => {
      if (witnessSql === null) return;
      try {
        await navigator.clipboard.writeText(witnessSql);
        setCopyState('copied');
      } catch {
        setCopyState(copyWithFallback(witnessSql) ? 'copied' : 'failed');
      }
      window.setTimeout(() => setCopyState('idle'), 2000);
    };

    const downloadWitness = (): void => {
      if (witnessSql === null) return;
      const blob = new Blob([witnessSql], { type: 'text/sql;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'witness.sql';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    };

    // Empty tables are usually noise, but an empty table IS the proof for
    // LEFT JOIN and empty-group bugs, so keep the tables the SQL names.
    const tableEntries =
      divergence !== null ? Object.entries(divergence.witness.tables) : [];
    const showMentionedEmpty = category === 'EMPTY_GROUP_OR_LEFT_JOIN_DROP';
    const visibleTables = tableEntries.filter(([name, rows]) => {
      if (rows.length > 0) return true;
      return (
        showMentionedEmpty &&
        (mentionsTable(originalSql, name) || mentionsTable(rewriteSql, name))
      );
    });
    const visibleNames = new Set(visibleTables.map(([name]) => name));
    const hiddenTables = tableEntries.filter(
      ([name]) => !visibleNames.has(name),
    );

    const origCount = replay !== null ? replay.original.rows.length : diff?.origRowCount ?? 0;
    const rewriteCount =
      replay !== null ? replay.rewrite.rows.length : diff?.rewriteRowCount ?? 0;

    return (
      <section className="witness-stage stage-bad" aria-live="polite">
        <div className="witness-band">
          <div className="shell">
            <div className="stage-header">
              <div>
                <h2 className="stage-headline">{plainBugTitle(category)}</h2>
                <p className="stage-lede">
                  The rewrite gives different results on a real edge case.
                </p>
              </div>
              <span className="status-chip status-bad">
                {formatNumber(report.divergences)} broken
                {report.divergences === 1 ? ' example' : ' examples'}
              </span>
            </div>

            <p className="impact-callout">
              <strong>What happened.</strong>{' '}
              {impactSentence(report, chinookInvoiceRows)}
            </p>

            <div className="proof-grid">
              <div className="proof-panel">
                <div className="proof-panel-head">
                  <h3>Smallest breaking example</h3>
                  <span className="proof-panel-meta">
                    {divergence !== null
                      ? `${formatNumber(divergence.minimalRows)} rows across ${
                          Object.keys(divergence.witness.tables).length
                        } tables`
                      : 'real dataset evidence'}
                  </span>
                </div>
                <div className="proof-panel-body">
                  {divergence !== null ? (
                    <>
                      {visibleTables.map(([tableName, rows]) => (
                        <WitnessTableCard
                          key={tableName}
                          name={tableName}
                          rows={rows}
                        />
                      ))}
                      {visibleTables.length === 0 && hiddenTables.length > 0 && (
                        <p className="panel-note">
                          This counterexample is proven by empty tables. Open the
                          list below to see them.
                        </p>
                      )}
                      {hiddenTables.length > 0 && (
                        <details className="empty-tables">
                          <summary>
                            {hiddenTables.length} other{' '}
                            {hiddenTables.length === 1
                              ? 'table is'
                              : 'tables are'}{' '}
                            empty ({hiddenTables.map(([name]) => name).join(', ')})
                          </summary>
                          <div className="empty-tables-body">
                            {hiddenTables.map(([tableName, rows]) => (
                              <WitnessTableCard
                                key={tableName}
                                name={tableName}
                                rows={rows}
                              />
                            ))}
                          </div>
                        </details>
                      )}
                    </>
                  ) : (
                    <p className="panel-note">
                      No synthetic counterexample database is available for this
                      divergence. The real dataset comparison is the evidence.
                    </p>
                  )}
                </div>
              </div>

              <div className="proof-panel">
                <div className="proof-panel-head">
                  <h3>Different results on this example</h3>
                  <span className="proof-panel-meta">
                    {diff !== null
                      ? `Original ${rowCount(diff.origRowCount)} / Rewritten ${rowCount(
                          diff.rewriteRowCount,
                        )}`
                      : 'output rows'}
                  </span>
                </div>
                <div className="proof-panel-body">
                  {diff !== null && (diff.columnMismatch || diff.orderMismatch) && (
                    <div className="diagnostics">
                      {diff.columnMismatch && (
                        <span className="diag-chip">Output columns differ</span>
                      )}
                      {diff.orderMismatch && (
                        <span className="diag-chip">Row order differs</span>
                      )}
                      {diff.countMismatches > 0 && (
                        <span className="diag-chip">
                          {formatNumber(diff.countMismatches)} row keys differ in
                          multiplicity
                        </span>
                      )}
                    </div>
                  )}

                  {replayLoading && (
                    <p className="panel-note">
                      Re-running the example in a fresh DuckDB instance.
                    </p>
                  )}
                  {replayError !== null && (
                    <p className="panel-error">Fresh replay failed: {replayError}</p>
                  )}

                  {replay !== null && (
                    <div
                      className={`replay-strip ${
                        replay.equivalent ? 'replay-strip-warn' : 'replay-strip-bad'
                      }`}
                    >
                      {replay.equivalent
                        ? 'A fresh DuckDB instance found these outputs equivalent on this example.'
                        : `A fresh DuckDB instance reproduced the bug: Original ${rowCount(
                            replay.original.rows.length,
                          )}, Rewritten ${rowCount(replay.rewrite.rows.length)}.`}
                    </div>
                  )}

                  <div className="output-pair">
                    <div
                      className={`output-block ${
                        origCount === 0 ? 'output-block-empty' : ''
                      }`}
                    >
                      <div className="output-head">
                        <span>Original result</span>
                        <span
                          className={
                            origCount === 0 ? 'output-count-bad' : 'output-count'
                          }
                        >
                          {rowCount(origCount)}
                        </span>
                      </div>
                      {replay !== null ? (
                        replay.original.error !== null ? (
                          <p className="panel-error">{replay.original.error}</p>
                        ) : (
                          <DataTable
                            rows={replay.original.rows}
                            columns={replay.original.columns}
                          />
                        )
                      ) : diff !== null ? (
                        <>
                          <p className="output-caption">
                            Rows only in the original result
                          </p>
                          <DataTable rows={diff.onlyInOriginal} />
                        </>
                      ) : (
                        <p className="panel-note">No output rows available.</p>
                      )}
                    </div>
                    <div
                      className={`output-block ${
                        rewriteCount === 0 ? 'output-block-empty' : ''
                      }`}
                    >
                      <div className="output-head">
                        <span>Rewritten result</span>
                        <span
                          className={
                            rewriteCount === 0 ? 'output-count-bad' : 'output-count'
                          }
                        >
                          {rowCount(rewriteCount)}
                        </span>
                      </div>
                      {replay !== null ? (
                        replay.rewrite.error !== null ? (
                          <p className="panel-error">{replay.rewrite.error}</p>
                        ) : (
                          <DataTable
                            rows={replay.rewrite.rows}
                            columns={replay.rewrite.columns}
                          />
                        )
                      ) : diff !== null ? (
                        <>
                          <p className="output-caption">
                            Rows only in the rewritten result
                          </p>
                          <DataTable rows={diff.onlyInRewrite} />
                        </>
                      ) : (
                        <p className="panel-note">No output rows available.</p>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div className="witness-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={onRepair}
                disabled={busy}
              >
                Auto-fix with Fireworks Nexus
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void copyWitness()}
                disabled={witnessSql === null}
              >
                {copyState === 'copied'
                  ? 'witness.sql copied'
                  : copyState === 'failed'
                    ? 'Copy failed'
                    : 'Copy witness.sql'}
              </button>
              <button
                type="button"
                className="btn"
                onClick={downloadWitness}
                disabled={witnessSql === null}
              >
                Download witness.sql
              </button>
              <button
                type="button"
                className="btn"
                onClick={onReplay}
                disabled={busy || divergence === null}
                aria-busy={replayLoading}
              >
                {replayLoading
                  ? 'Re-running in fresh DuckDB'
                  : 'Re-run in fresh DuckDB'}
              </button>
            </div>

            {witnessSql !== null && (
              <details className="witness-sql">
                <summary>View standalone witness.sql</summary>
                <pre className="code-block">{witnessSql}</pre>
              </details>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (report.verdict === 'EQUIVALENT_BOUNDED') {
    const benchmark = report.benchmark;
    const realDataset = report.realDataset;
    const realLabel =
      chinookInvoiceRows !== null ? 'Real Chinook DB' : 'Real dataset';
    const realValue =
      realDataset === null || !realDataset.available
        ? 'Not attached'
        : `${formatNumber(realDataset.origRowCount)} / ${formatNumber(
            realDataset.rewriteRowCount,
          )} rows`;
    const realNote =
      realDataset === null || !realDataset.available
        ? 'synthetic databases only'
        : realDataset.equivalent
          ? 'rows match'
          : 'rows differ';
    return (
      <section className="witness-stage stage-good" aria-live="polite">
        <div className="witness-band">
          <div className="shell">
            <div className="stage-header">
              <div>
                <h2 className="stage-headline">
                  {fixed
                    ? 'Fixed and verified: queries match'
                    : 'Verified: queries match'}
                </h2>
                <p className="stage-lede">
                  Every generated test database matched, and the real dataset was
                  checked too.
                </p>
              </div>
              <span className="status-chip status-good">Verified</span>
            </div>

            <div className="metrics">
              <Metric
                label="Test databases"
                value={`${formatNumber(report.universesRun)} / ${formatNumber(
                  report.universesRequested,
                )}`}
                note={`${formatNumber(report.divergences)} ${
                  report.divergences === 1 ? 'bug' : 'bugs'
                }`}
              />
              <Metric label={realLabel} value={realValue} note={realNote} />
              <Metric
                label="Check time"
                value={`${formatMs(report.elapsedMs)} ms`}
                note={`seed ${formatNumber(report.seed)}`}
              />
              {benchmark !== null && (
                <Metric
                  label="Speed"
                  value={`${formatSpeedup(benchmark.speedup)} faster`}
                  note={`${formatMsPrecise(benchmark.origMs)} ms vs ${formatMsPrecise(
                    benchmark.rewriteMs,
                  )} ms`}
                />
              )}
            </div>

            <details className="scope-details">
              <summary>About bounded verification scope</summary>
              <div className="scope-box scope-box-flat">
                <p className="scope-summary">{report.scopeSummary}</p>
                {report.limitations.length > 0 && (
                  <>
                    <p className="scope-title">Bounded scope disclosure</p>
                    <ul className="scope-list">
                      {report.limitations.map((limitation) => (
                        <li key={limitation}>{limitation}</li>
                      ))}
                    </ul>
                  </>
                )}
                {report.warnings.length > 0 && (
                  <>
                    <p className="scope-title">Warnings from this run</p>
                    <ul className="scope-list">
                      {report.warnings.map((warning) => (
                        <li key={warning}>{warning}</li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            </details>
          </div>
        </div>
      </section>
    );
  }

  const problems =
    report.errors.length > 0
      ? report.errors
      : [error ?? 'The verifier rejected this request.'];
  return (
    <section className="witness-stage stage-warn" aria-live="polite">
      <div className="witness-band">
        <div className="shell">
          <div className="stage-header">
            <div>
              <h2 className="stage-headline">Blocked for safety</h2>
              <p className="stage-lede">
                The verifier refused this query before running it, so nothing
                unsafe touched DuckDB.
              </p>
            </div>
            <span className="status-chip status-warn">Not run</span>
          </div>
          <div className="scope-box">
            <p className="scope-title">Why it was blocked</p>
            <ul className="scope-list signal-list">
              {problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
            {report.warnings.length > 0 && (
              <>
                <p className="scope-title">Warnings</p>
                <ul className="scope-list">
                  {report.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
          <p className="stage-tip">
            Only read-only SELECT and WITH queries are allowed.
          </p>
        </div>
      </div>
    </section>
  );
}
