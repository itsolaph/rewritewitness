import type { PresetCase } from '@rewritewitness/core';

export const CUSTOM_CASE_ID = 'custom';

export interface CaseBarProps {
  presets: PresetCase[];
  presetsLoading: boolean;
  presetsError: string | null;
  selectedId: string;
  onSelect: (id: string) => void;
  caseSummary: string;
  showRealChinookToggle: boolean;
  useRealChinook: boolean;
  onUseRealChinookChange: (value: boolean) => void;
  schemaDDL: string;
  onSchemaDDLChange: (value: string) => void;
  onReset: () => void;
}

export default function CaseBar({
  presets,
  presetsLoading,
  presetsError,
  selectedId,
  onSelect,
  caseSummary,
  showRealChinookToggle,
  useRealChinook,
  onUseRealChinookChange,
  schemaDDL,
  onSchemaDDLChange,
  onReset,
}: CaseBarProps) {
  const verifyPresets = presets.filter((preset) => preset.mode === 'verify');
  const optimizePresets = presets.filter((preset) => preset.mode === 'optimize');

  return (
    <section className="case-bar" aria-label="Case selection">
      <div className="shell case-bar-inner">
        <div className="case-main">
          <div className="case-picker">
            <label className="field-label" htmlFor="preset-select">
              Case
            </label>
            <select
              id="preset-select"
              className="preset-select"
              value={selectedId}
              disabled={presetsLoading}
              onChange={(event) => {
                const id = event.target.value;
                if (id.length > 0) onSelect(id);
              }}
            >
              {presetsLoading && <option value="loading">Loading cases</option>}
              {presetsError !== null && (
                <option value="error">Presets unavailable</option>
              )}
              <optgroup label="SQL rewrite traps">
                {verifyPresets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.title}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Optimize and prove">
                {optimizePresets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.title}
                  </option>
                ))}
              </optgroup>
              <option value={CUSTOM_CASE_ID}>Custom SQL</option>
            </select>
          </div>
          <p className="case-summary">{caseSummary}</p>
        </div>
        <div className="case-controls">
          {showRealChinookToggle && (
            <label className="toggle">
              <input
                type="checkbox"
                checked={useRealChinook}
                onChange={(event) =>
                  onUseRealChinookChange(event.target.checked)
                }
              />
              Use real Chinook SQLite database
            </label>
          )}
          <button type="button" className="btn" onClick={onReset}>
            Reset case
          </button>
        </div>
        <details className="schema-panel">
          <summary>Schema DDL</summary>
          <textarea
            className="schema-editor"
            value={schemaDDL}
            spellCheck={false}
            onChange={(event) => onSchemaDDLChange(event.target.value)}
            aria-label="Schema DDL for the selected case"
          />
        </details>
      </div>
    </section>
  );
}
