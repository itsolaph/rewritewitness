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
  fixed: boolean;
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
  fixed,
  onVerify,
  onRepair,
  onOptimize,
  onApplyRepair,
  applyAvailable,
  optimizeSummary,
}: SqlWorkbenchProps) {
  const locked = busy !== null;
  const rewritePaneTitle =
    mode === 'optimize' ? 'Faster verified SQL' : 'Rewritten SQL';

  const rewritePaneSub =
    mode === 'optimize'
      ? 'Generated & checked'
      : fixed
        ? 'Fixed & verified'
        : 'Under test';

  const rewritePlaceholder =
    mode === 'optimize'
      ? "Click 'Speed up with Fireworks Nexus' below to generate and verify a faster query."
      : 'Paste the rewritten query to check against the original.';

  return (
    <section className="workbench" aria-label="SQL workbench">
      <div className="shell">
        <div className="workbench-grid">
          <div className="pane">
            <div className="pane-head">
              <span className="pane-title-block">
                <span className="pane-title">Original SQL</span>
                <span className="pane-sub">Trusted version</span>
              </span>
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
              <span className="pane-title-block">
                <span className="pane-title">{rewritePaneTitle}</span>
                <span
                  className={`pane-sub ${fixed ? 'pane-sub-good' : ''}`}
                >
                  {rewritePaneSub}
                </span>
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
              ? 'DuckDB tests both queries on many small generated databases, then checks the real Chinook data when it is attached.'
              : 'Fireworks Nexus proposes faster queries. DuckDB proves each one gives the same results before it lands in the right pane.'}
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
                  {verifying ? 'Checking queries' : 'Check queries'}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={onRepair}
                  disabled={locked}
                  aria-busy={repairing}
                >
                  {repairing
                    ? 'Fixing with Fireworks Nexus'
                    : 'Auto-fix with Fireworks Nexus'}
                </button>
                {applyAvailable && (
                  <button
                    type="button"
                    className="btn btn-accept"
                    onClick={onApplyRepair}
                    disabled={locked}
                  >
                    Use fixed SQL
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
                    ? 'Speeding up with Fireworks Nexus'
                    : 'Speed up with Fireworks Nexus'}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={onVerify}
                  disabled={locked || rewriteSql.trim().length === 0}
                  aria-busy={verifying}
                >
                  {verifying ? 'Re-checking current pair' : 'Re-check current pair'}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
