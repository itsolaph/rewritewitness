import { useState } from 'react';
import type { TableRow, VerificationReport } from '@rewritewitness/core';
import type { WitnessReplayReport } from '../api';
import {
  basename,
  divergenceCount,
  formatMs,
  formatMsPrecise,
  formatNumber,
  formatSpeedup,
  humanizeCategory,
  humanizeStrategy,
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
}: WitnessStageProps) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  if (report === null) {
    if (verifying) {
      return (
        <section className="witness-stage stage-loading" aria-live="polite">
          <div className="witness-band">
            <div className="shell">
              <h2 className="stage-headline">Running DuckDB verification</h2>
              <p className="stage-lede">
                Fuzzing bounded universes, minimizing the first counterexample, and
                checking the real Chinook dataset when it is attached.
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
              <h2 className="stage-headline">The request could not be verified</h2>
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
            <h2 className="stage-headline">Ready for a live DuckDB run</h2>
            <p className="stage-lede">
              Choose a case or edit the SQL, then run verification. A divergence
              lands here as a minimized counterexample database with the exact
              original and rewrite output rows.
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
    const realDataset = report.realDataset;
    const realAlert =
      realDataset !== null && realDataset.available && !realDataset.equivalent;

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

    return (
      <section className="witness-stage stage-bad" aria-live="polite">
        <div className="witness-band">
          <div className="shell">
            <div className="stage-header">
              <div>
                <h2 className="stage-headline">
                  Divergence found: {humanizeCategory(category)}
                </h2>
                <p className="stage-proof">
                  {divergence !== null ? (
                    <>
                      Shrunk {formatNumber(divergence.originalRowsBeforeMinimize)} rows
                      to {formatNumber(divergence.minimalRows)} minimal rows over{' '}
                      {formatNumber(divergence.minimizationIterations)} minimization
                      passes. Verification took {formatMs(report.elapsedMs)} ms with the{' '}
                      {humanizeStrategy(divergence.strategy)} strategy.
                    </>
                  ) : (
                    <>
                      The pair diverged on the attached real dataset, so no synthetic
                      witness was minimized. Verification took {formatMs(report.elapsedMs)}{' '}
                      ms.
                    </>
                  )}
                </p>
              </div>
              <span className="status-chip status-bad">
                {formatNumber(report.divergences)} divergent
                {report.divergences === 1 ? ' universe' : ' universes'}
              </span>
            </div>

            {realAlert && realDataset !== null && (
              <div className="real-alert">
                <strong>Real Chinook data diverges.</strong>{' '}
                {chinookInvoiceRows !== null ? (
                  <>
                    Original {formatNumber(realDataset.origRowCount)} rows versus
                    rewrite {formatNumber(realDataset.rewriteRowCount)} rows on{' '}
                    {formatNumber(chinookInvoiceRows)} real invoices.
                  </>
                ) : (
                  <>
                    Original {formatNumber(realDataset.origRowCount)} rows versus
                    rewrite {formatNumber(realDataset.rewriteRowCount)} rows on the
                    attached {basename(realDataset.path)} dataset.
                  </>
                )}
                {realDataset.error !== null && ` ${realDataset.error}`}
              </div>
            )}

            <div className="proof-grid">
              <div className="proof-panel">
                <div className="proof-panel-head">
                  <h3>Minimal counterexample database</h3>
                  <span className="proof-panel-meta">
                    {divergence !== null
                      ? `${formatNumber(divergence.minimalRows)} rows across ${
                          Object.keys(divergence.witness.tables).length
                        } tables`
                      : 'no minimized witness'}
                  </span>
                </div>
                <div className="proof-panel-body">
                  {divergence !== null ? (
                    Object.entries(divergence.witness.tables).map(([tableName, rows]) => (
                      <WitnessTableCard key={tableName} name={tableName} rows={rows} />
                    ))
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
                  <h3>Output divergence proof</h3>
                  <span className="proof-panel-meta">
                    {diff !== null
                      ? `original ${formatNumber(diff.origRowCount)} rows, rewrite ${formatNumber(diff.rewriteRowCount)} rows`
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
                    <p className="panel-note">Replaying the witness in a fresh DuckDB instance.</p>
                  )}
                  {replayError !== null && (
                    <p className="panel-error">Fresh replay failed: {replayError}</p>
                  )}

                  {replay !== null ? (
                    <>
                      <div
                        className={`replay-strip ${
                          replay.equivalent ? 'replay-strip-warn' : 'replay-strip-bad'
                        }`}
                      >
                        {replay.equivalent
                          ? 'A fresh DuckDB instance found the outputs equivalent on this witness.'
                          : `A fresh DuckDB instance reproduced the divergence: original ${formatNumber(
                              replay.original.rows.length,
                            )} rows, rewrite ${formatNumber(
                              replay.rewrite.rows.length,
                            )} rows, category ${humanizeCategory(replay.category)}.`}
                      </div>
                      <div className="output-pair">
                        <div className="output-block">
                          <div className="output-head">
                            <span>Original output</span>
                            <span>{formatNumber(replay.original.rows.length)} rows</span>
                          </div>
                          {replay.original.error !== null ? (
                            <p className="panel-error">{replay.original.error}</p>
                          ) : (
                            <DataTable
                              rows={replay.original.rows}
                              columns={replay.original.columns}
                            />
                          )}
                        </div>
                        <div className="output-block">
                          <div className="output-head">
                            <span>Rewrite output</span>
                            <span>{formatNumber(replay.rewrite.rows.length)} rows</span>
                          </div>
                          {replay.rewrite.error !== null ? (
                            <p className="panel-error">{replay.rewrite.error}</p>
                          ) : (
                            <DataTable
                              rows={replay.rewrite.rows}
                              columns={replay.rewrite.columns}
                            />
                          )}
                        </div>
                      </div>
                    </>
                  ) : (
                    diff !== null && (
                      <div className="output-pair">
                        <div className="output-block">
                          <div className="output-head">
                            <span>Only in original output</span>
                            <span>{formatNumber(diff.onlyInOriginal.length)} rows</span>
                          </div>
                          <DataTable rows={diff.onlyInOriginal} />
                        </div>
                        <div className="output-block">
                          <div className="output-head">
                            <span>Only in rewrite output</span>
                            <span>{formatNumber(diff.onlyInRewrite.length)} rows</span>
                          </div>
                          <DataTable rows={diff.onlyInRewrite} />
                        </div>
                      </div>
                    )
                  )}
                </div>
              </div>
            </div>

            <div className="witness-actions">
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
                {replayLoading ? 'Replaying in fresh DuckDB' : 'Replay in fresh DuckDB'}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={onRepair}
                disabled={busy}
              >
                Repair with Fireworks Nexus
              </button>
            </div>

            {witnessSql !== null && (
              <details className="witness-sql">
                <summary>Standalone witness.sql</summary>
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
    return (
      <section className="witness-stage stage-good" aria-live="polite">
        <div className="witness-band">
          <div className="shell">
            <div className="stage-header">
              <div>
                <h2 className="stage-headline">Bounded equivalence verified</h2>
                <p className="stage-lede">
                  {formatNumber(report.universesRun)} of{' '}
                  {formatNumber(report.universesRequested)} adversarial universes ran
                  with {divergenceCount(report.divergences)}.
                </p>
              </div>
              <span className="status-chip status-good">Verified</span>
            </div>

            <div className="metrics">
              <Metric
                label="Universes run"
                value={`${formatNumber(report.universesRun)} / ${formatNumber(
                  report.universesRequested,
                )}`}
                note={`${divergenceCount(report.divergences)}`}
              />
              <Metric
                label="Real Chinook dataset"
                value={
                  realDataset === null || !realDataset.available
                    ? 'Not attached'
                    : realDataset.equivalent
                      ? 'Rows match'
                      : 'Divergent'
                }
                note={
                  realDataset !== null && realDataset.available
                    ? `${formatNumber(realDataset.origRowCount)} original rows, ${formatNumber(
                        realDataset.rewriteRowCount,
                      )} rewrite rows`
                    : 'bounded synthetic universes only'
                }
              />
              <Metric
                label="Verification time"
                value={`${formatMs(report.elapsedMs)} ms`}
                note={`seed ${formatNumber(report.seed)}`}
              />
              {benchmark !== null && (
                <Metric
                  label="DuckDB benchmark"
                  value={`${formatSpeedup(benchmark.speedup)} faster`}
                  note={`${formatMsPrecise(benchmark.origMs)} ms original versus ${formatMsPrecise(
                    benchmark.rewriteMs,
                  )} ms rewrite over ${formatNumber(benchmark.runs)} runs`}
                />
              )}
            </div>

            <div className="scope-box">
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
          </div>
        </div>
      </section>
    );
  }

  const problems = report.errors.length > 0 ? report.errors : [error ?? 'The verifier rejected this request.'];
  return (
    <section className="witness-stage stage-warn" aria-live="polite">
      <div className="witness-band">
        <div className="shell">
          <div className="stage-header">
            <div>
              <h2 className="stage-headline">Fail-closed: request rejected</h2>
              <p className="stage-lede">
                The verifier refused this request before it could execute an unsafe
                or unsupported query.
              </p>
            </div>
            <span className="status-chip status-warn">Unsupported</span>
          </div>
          <div className="scope-box">
            <p className="scope-title">Errors</p>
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
        </div>
      </div>
    </section>
  );
}
