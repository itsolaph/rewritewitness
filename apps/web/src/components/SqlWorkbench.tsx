export interface SqlWorkbenchProps {
  mode: 'verify' | 'optimize';
  originalSql: string;
  rewriteSql: string;
  onOriginalSqlChange: (value: string) => void;
  onRewriteSqlChange: (value: string) => void;
  busy: 'verify' | 'repair' | 'optimize' | 'replay' | null;
  verifying: boolean;
  repairing: boolean;
  optimizing: boolean;
  onVerify: () => void;
  onRepair: () => void;
  onOptimize: () => void;
  onApplyRepair: () => void;
  applyAvailable: boolean;
  optimizeSummary: string | null;
}

export default function SqlWorkbench({
  mode,
  originalSql,
  rewriteSql,
  onOriginalSqlChange,
  onRewriteSqlChange,
  busy,
  verifying,
  repairing,
  optimizing,
  onVerify,
  onRepair,
  onOptimize,
  onApplyRepair,
  applyAvailable,
  optimizeSummary,
}: SqlWorkbenchProps) {
  const locked = busy !== null;
  const rewritePaneTitle =
    mode === 'optimize'
      ? optimizeSummary !== null
        ? 'Verified optimized SQL'
        : 'Optimized rewrite'
      : 'Candidate rewrite SQL';

  const rewritePlaceholder =
    mode === 'optimize'
      ? optimizing
        ? 'Fireworks Nexus is proposing faster rewrites. DuckDB will prove each candidate before any SQL lands here.'
        : 'Run Optimize and prove to generate a faster rewrite. Every candidate is checked by DuckDB for bounded equivalence before it appears here.'
      : 'Paste the candidate rewrite that should be proven equivalent to the original query.';

  return (
    <section className="workbench" aria-label="SQL workbench">
      <div className="shell">
        <div className="workbench-grid">
          <div className="pane">
            <div className="pane-head">
              <span>Original SQL</span>
              <span className="pane-tag">ground truth</span>
            </div>
            <textarea
              className="sql-editor"
              value={originalSql}
              spellCheck={false}
              aria-label="Original SQL"
              onChange={(event) => onOriginalSqlChange(event.target.value)}
            />
          </div>
          <div className="pane">
            <div className="pane-head">
              <span>{rewritePaneTitle}</span>
              <span className="pane-tag">
                {mode === 'optimize'
                  ? optimizeSummary !== null
                    ? 'verified'
                    : 'awaiting proof'
                  : 'candidate'}
              </span>
            </div>
            {optimizeSummary !== null && (
              <p className="pane-verified">{optimizeSummary}</p>
            )}
            <textarea
              className="sql-editor"
              value={rewriteSql}
              spellCheck={false}
              aria-label={rewritePaneTitle}
              placeholder={rewritePlaceholder}
              onChange={(event) => onRewriteSqlChange(event.target.value)}
            />
          </div>
        </div>
      </div>
      <div className="action-bar">
        <div className="shell action-bar-inner">
          <p className="action-hint">
            {mode === 'verify'
              ? 'DuckDB fuzzes bounded universes, minimizes the first counterexample, and checks the real Chinook dataset when attached.'
              : 'Nexus proposes faster rewrites; DuckDB proves each one equivalent and benchmarks it on the real Chinook dataset.'}
          </p>
          <div className="action-buttons">
            {mode === 'verify' ? (
              <>
                <button
                  type="button"
                  className="btn"
                  onClick={onVerify}
                  disabled={locked}
                  aria-busy={verifying}
                >
                  {verifying ? 'Verifying with DuckDB' : 'Verify with DuckDB'}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={onRepair}
                  disabled={locked}
                  aria-busy={repairing}
                >
                  {repairing
                    ? 'Repairing with Fireworks Nexus'
                    : 'Repair with Fireworks Nexus'}
                </button>
                {applyAvailable && (
                  <button
                    type="button"
                    className="btn btn-accept"
                    onClick={onApplyRepair}
                    disabled={locked}
                  >
                    Apply verified repair
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={onOptimize}
                  disabled={locked}
                  aria-busy={optimizing}
                >
                  {optimizing
                    ? 'Optimizing and proving with Fireworks Nexus'
                    : 'Optimize and prove with Fireworks Nexus'}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={onVerify}
                  disabled={locked || rewriteSql.trim().length === 0}
                  aria-busy={verifying}
                >
                  {verifying ? 'Verifying with DuckDB' : 'Verify with DuckDB'}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
