import type { HealthResponse } from '../api';
import { formatNumber } from '../format';

export interface TopBarProps {
  mode: 'verify' | 'optimize';
  onModeChange: (mode: 'verify' | 'optimize') => void;
  health: HealthResponse | null;
  healthError: string | null;
  chinookInvoiceRows: number | null;
}

function Readout({
  label,
  value,
  tone,
  title,
}: {
  label: string;
  value: string;
  tone: 'ok' | 'off' | 'unknown';
  title?: string;
}) {
  return (
    <div className="readout" title={title}>
      <span className="readout-label">{label}</span>
      <span className="readout-value">
        <span className={`readout-dot readout-dot-${tone}`} aria-hidden="true" />
        {value}
      </span>
    </div>
  );
}

export default function TopBar({
  mode,
  onModeChange,
  health,
  healthError,
  chinookInvoiceRows,
}: TopBarProps) {
  const nexusValue = (() => {
    if (healthError !== null) return 'unreachable';
    if (health === null) return 'checking';
    if (!health.nexusConfigured) return 'key missing';
    const model = health.model === 'auto' ? 'Auto' : health.model;
    return `${model} open-weight`;
  })();

  const chinookValue = (() => {
    if (healthError !== null) return 'unreachable';
    if (health === null) return 'checking';
    if (!health.chinookAvailable) return 'dataset missing';
    if (chinookInvoiceRows !== null) {
      return `${formatNumber(chinookInvoiceRows)} invoices`;
    }
    return 'attached';
  })();

  return (
    <header className="topbar">
      <div className="shell topbar-inner">
        <div className="wordmark">RewriteWitness</div>
        <div className="mode-tabs" role="tablist" aria-label="Workbench mode">
          <button
            type="button"
            role="tab"
            className="mode-tab"
            aria-selected={mode === 'verify'}
            onClick={() => onModeChange('verify')}
          >
            Verify and repair
          </button>
          <button
            type="button"
            role="tab"
            className="mode-tab"
            aria-selected={mode === 'optimize'}
            onClick={() => onModeChange('optimize')}
          >
            Optimize and prove
          </button>
        </div>
        <div className="readiness">
          <Readout
            label="DuckDB"
            value={
              healthError !== null
                ? 'unreachable'
                : health === null
                  ? 'checking'
                  : health.duckdbReady
                    ? 'ready'
                    : 'not ready'
            }
            tone={
              healthError !== null || health === null
                ? 'unknown'
                : health.duckdbReady
                  ? 'ok'
                  : 'off'
            }
          />
          <Readout
            label="Chinook"
            value={chinookValue}
            tone={
              healthError !== null || health === null
                ? 'unknown'
                : health.chinookAvailable
                  ? 'ok'
                  : 'off'
            }
          />
          <Readout
            label="Fireworks Nexus"
            value={nexusValue}
            tone={
              healthError !== null || health === null
                ? 'unknown'
                : health.nexusConfigured
                  ? 'ok'
                  : 'off'
            }
            title={
              health !== null ? `Providers: ${health.providers}` : undefined
            }
          />
        </div>
      </div>
    </header>
  );
}
