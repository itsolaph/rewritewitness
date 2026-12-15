import { useEffect, useState } from 'react';
import type { PresetCase } from '@rewritewitness/core';

export const CUSTOM_CASE_ID = 'custom';

export type CustomStarter = 'null-bug' | 'clean' | 'safety';

export interface FlowStep {
  label: string;
  state: 'done' | 'active' | 'todo';
}

export interface CaseBarProps {
  mode: 'verify' | 'optimize';
  intro: string;
  flow: readonly FlowStep[];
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
  onLoadCustomStarter: (starter: CustomStarter) => void;
}

/** Short, plain-language names for every curated case. */
const PRESET_LABELS: Record<string, string> = {
  'chinook-not-in-null': 'Missing NULL rows',
  'chinook-join-fanout': 'Double-counted revenue',
  'saas-left-join-where': 'Dropped unpaid users',
  'saas-count-star-empty': 'Wrong zero counts',
  'saas-avg-null-denom': 'Skewed averages',
  'saas-union-bag-dup': 'Lost duplicate payments',
  'chinook-optimize-slow': 'Slow customer revenue query',
};

function labelFor(preset: PresetCase): string {
  return PRESET_LABELS[preset.id] ?? preset.title;
}

export default function CaseBar({
  mode,
  intro,
  flow,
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
  onLoadCustomStarter,
}: CaseBarProps) {
  const [schemaOpen, setSchemaOpen] = useState(false);
  const isCustom = selectedId === CUSTOM_CASE_ID;

  // Presets stay tidy; custom SQL opens the schema so nobody has to hunt for it.
  useEffect(() => {
    setSchemaOpen(selectedId === CUSTOM_CASE_ID);
  }, [selectedId]);

  const verifyPresets = presets.filter((preset) => preset.mode === 'verify');
  const optimizePresets = presets.filter((preset) => preset.mode === 'optimize');
  const shownPresets = mode === 'verify' ? verifyPresets : optimizePresets;

  return (
    <section className="case-bar" aria-label="Case selection">
      <div className="shell case-bar-inner">
        <div className="intro-block">
          <p className="intro-line">{intro}</p>
          <ol className="flow-steps" aria-label="How this works">
            {flow.map((step) => (
              <li
                key={step.label}
                className={`flow-step flow-step-${step.state}`}
                aria-current={step.state === 'active' ? 'step' : undefined}
              >
                {step.label}
              </li>
            ))}
          </ol>
        </div>

        <div className="case-main">
          <div className="case-pills" role="group" aria-label="Example cases">
            {presetsLoading && (
              <span className="case-loading">Loading examples...</span>
            )}
            {presetsError !== null && !presetsLoading && (
              <span className="case-loading">
                Examples unavailable. Custom SQL still works.
              </span>
            )}
            {shownPresets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="case-pill"
                aria-pressed={selectedId === preset.id}
                title={preset.title}
                onClick={() => onSelect(preset.id)}
              >
                {labelFor(preset)}
              </button>
            ))}
            {mode === 'verify' && (
              <button
                type="button"
                className="case-pill"
                aria-pressed={isCustom}
                onClick={() => onSelect(CUSTOM_CASE_ID)}
              >
                Paste your own SQL
              </button>
            )}
          </div>

          <div className="case-meta-row">
            <p className="case-summary">{caseSummary}</p>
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
                  Use real Chinook DB
                </label>
              )}
              <button type="button" className="btn" onClick={onReset}>
                Reset
              </button>
            </div>
          </div>

          {mode === 'verify' && isCustom && (
            <div className="case-starters">
              <span className="starter-label">Try a starter:</span>
              <button
                type="button"
                className="link-btn"
                onClick={() => onLoadCustomStarter('null-bug')}
              >
                Try NULL bug
              </button>
              <button
                type="button"
                className="link-btn"
                onClick={() => onLoadCustomStarter('clean')}
              >
                Try clean rewrite
              </button>
              <button
                type="button"
                className="link-btn"
                onClick={() => onLoadCustomStarter('safety')}
              >
                Test safety guard (DROP TABLE)
              </button>
            </div>
          )}
        </div>

        <details
          className="schema-panel"
          open={schemaOpen}
          onToggle={(event) => setSchemaOpen(event.currentTarget.open)}
        >
          <summary>Schema (DDL)</summary>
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
