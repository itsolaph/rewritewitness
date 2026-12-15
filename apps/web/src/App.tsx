import { useCallback, useEffect, useRef, useState } from 'react';
import type { PresetCase, UniverseDivergence, VerificationReport } from '@rewritewitness/core';
import type { WitnessReplayReport } from './api';
import {
  fetchHealth,
  fetchPresets,
  runReplayWitness,
  runVerify,
  streamOptimize,
  streamRepair,
  type ChinookStats,
  type HealthResponse,
  type OptimizePayload,
  type RepairPayload,
  type VerifyPayload,
} from './api';
import type { CegisActivity } from './cegisLive';
import { reduceCegisEvent, startActivity } from './cegisLive';
import TopBar from './components/TopBar';
import CaseBar, {
  CUSTOM_CASE_ID,
  type CustomStarter,
  type FlowStep,
} from './components/CaseBar';
import SqlWorkbench from './components/SqlWorkbench';
import WitnessStage from './components/WitnessStage';
import CegisPanel from './components/CegisPanel';
import {
  divergenceCount,
  errorMessage,
  formatNumber,
  formatSpeedup,
  formatSqlForDisplay,
} from './format';

const DEFAULT_VERIFY_PRESET = 'chinook-not-in-null';
const OPTIMIZE_PRESET = 'chinook-optimize-slow';
const OPTIMIZE_CASE_SUMMARY =
  'A slow customer revenue query. Fireworks Nexus will try to make it faster, and DuckDB will prove the results stay the same.';

const CUSTOM_SCHEMA = `CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  email VARCHAR
);

CREATE TABLE logins (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  at TIMESTAMP
);`;

const CUSTOM_ORIGINAL_SQL = `SELECT u.id, COUNT(l.id) AS login_count
FROM users u
LEFT JOIN logins l ON l.user_id = u.id
GROUP BY u.id`;

const CUSTOM_REWRITE_SQL = `SELECT u.id, COUNT(*) AS login_count
FROM users u
LEFT JOIN logins l ON l.user_id = u.id
GROUP BY u.id`;

const STARTER_NULL_ORIGINAL = `SELECT u.id, u.email
FROM users u
WHERE NOT EXISTS (
  SELECT 1
  FROM logins l
  WHERE l.user_id = u.id
)`;

const STARTER_NULL_REWRITE = `SELECT u.id, u.email
FROM users u
WHERE u.id NOT IN (
  SELECT user_id
  FROM logins
)`;

const STARTER_CLEAN_REWRITE = `SELECT u.id, u.email
FROM users u
LEFT JOIN logins l ON l.user_id = u.id
WHERE l.user_id IS NULL`;

const STARTER_GUARD_ORIGINAL = `SELECT id, email
FROM users`;

const STARTER_GUARD_REWRITE = 'DROP TABLE users;';

type Mode = 'verify' | 'optimize';
type BusyKind = 'verify' | 'repair' | 'optimize' | 'replay' | null;

interface ReplayPayloadCore {
  schemaDDL: string;
  originalSql: string;
  rewriteSql: string;
}

export default function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [presets, setPresets] = useState<PresetCase[]>([]);
  const [chinookStats, setChinookStats] = useState<ChinookStats | null>(null);
  const [presetsLoading, setPresetsLoading] = useState(true);
  const [presetsError, setPresetsError] = useState<string | null>(null);

  const [mode, setMode] = useState<Mode>('verify');
  const [selectedId, setSelectedId] = useState<string>(DEFAULT_VERIFY_PRESET);
  const [schemaDDL, setSchemaDDL] = useState('');
  const [originalSql, setOriginalSql] = useState('');
  const [rewriteSql, setRewriteSql] = useState('');
  const [useRealChinook, setUseRealChinook] = useState(true);

  const [report, setReport] = useState<VerificationReport | null>(null);
  const [reportError, setReportError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [replay, setReplay] = useState<WitnessReplayReport | null>(null);
  const [replayLoading, setReplayLoading] = useState(false);
  const [replayError, setReplayError] = useState<string | null>(null);
  const [cegis, setCegis] = useState<CegisActivity | null>(null);

  const verifySeq = useRef(0);
  const replaySeq = useRef(0);
  const cegisSeq = useRef(0);

  const selectedPreset =
    presets.find((preset) => preset.id === selectedId) ?? null;
  const showRealChinookToggle = selectedPreset?.sqlitePath != null;
  const realFlag = showRealChinookToggle && useRealChinook;
  const chinookInvoiceRows = chinookStats?.['Invoice']?.rows ?? null;

  const replayFor = useCallback(
    async (divergence: UniverseDivergence, payload: ReplayPayloadCore) => {
      const seq = ++replaySeq.current;
      setReplayLoading(true);
      setReplayError(null);
      setReplay(null);
      try {
        const response = await runReplayWitness({
          schemaDDL: payload.schemaDDL,
          witness: divergence.witness,
          originalSql: payload.originalSql,
          rewriteSql: payload.rewriteSql,
        });
        if (seq !== replaySeq.current) return;
        setReplay(response.report);
      } catch (error) {
        if (seq !== replaySeq.current) return;
        setReplayError(errorMessage(error));
      } finally {
        if (seq === replaySeq.current) setReplayLoading(false);
      }
    },
    [],
  );

  const verifyWith = useCallback(
    async (payload: VerifyPayload) => {
      const seq = ++verifySeq.current;
      setVerifying(true);
      setReportError(null);
      setReplay(null);
      setReplayError(null);
      replaySeq.current += 1;
      setReplayLoading(false);
      try {
        const response = await runVerify(payload);
        if (seq !== verifySeq.current) return;
        setReport(response.report);
        const divergence = response.report.firstDivergence;
        if (response.report.verdict === 'DIVERGENT' && divergence !== null) {
          void replayFor(divergence, {
            schemaDDL: payload.schemaDDL,
            originalSql: payload.originalSql,
            rewriteSql: payload.rewriteSql,
          });
        }
      } catch (error) {
        if (seq !== verifySeq.current) return;
        setReport(null);
        setReportError(errorMessage(error));
      } finally {
        if (seq === verifySeq.current) setVerifying(false);
      }
    },
    [replayFor],
  );

  const clearResults = useCallback(() => {
    verifySeq.current += 1;
    replaySeq.current += 1;
    cegisSeq.current += 1;
    setReport(null);
    setReportError(null);
    setVerifying(false);
    setReplay(null);
    setReplayError(null);
    setReplayLoading(false);
    setCegis(null);
  }, []);

  const applyPreset = useCallback(
    (preset: PresetCase, runVerifyNow = true) => {
      clearResults();
      setSelectedId(preset.id);
      setMode(preset.mode);
      setSchemaDDL(preset.schemaDDL);
      setOriginalSql(preset.originalSql);
      // Optimize mode starts from the slow query only. The right pane stays
      // empty until Nexus proposes a rewrite and DuckDB proves it.
      setRewriteSql(preset.mode === 'optimize' ? '' : preset.rewriteSql);
      const real = preset.sqlitePath !== null;
      setUseRealChinook(real);
      if (preset.mode === 'verify' && runVerifyNow) {
        void verifyWith({
          schemaDDL: preset.schemaDDL,
          originalSql: preset.originalSql,
          rewriteSql: preset.rewriteSql,
          useRealChinook: real,
        });
      }
    },
    [clearResults, verifyWith],
  );

  const applyCustomCase = useCallback(() => {
    clearResults();
    setSelectedId(CUSTOM_CASE_ID);
    setMode('verify');
    setSchemaDDL(CUSTOM_SCHEMA);
    setOriginalSql(CUSTOM_ORIGINAL_SQL);
    setRewriteSql(CUSTOM_REWRITE_SQL);
    setUseRealChinook(false);
  }, [clearResults]);

  const applyCustomStarter = useCallback(
    (starter: CustomStarter) => {
      let nextOriginal = STARTER_NULL_ORIGINAL;
      let nextRewrite = STARTER_NULL_REWRITE;
      if (starter === 'clean') {
        nextRewrite = STARTER_CLEAN_REWRITE;
      } else if (starter === 'safety') {
        nextOriginal = STARTER_GUARD_ORIGINAL;
        nextRewrite = STARTER_GUARD_REWRITE;
      }
      clearResults();
      setSelectedId(CUSTOM_CASE_ID);
      setMode('verify');
      setSchemaDDL(CUSTOM_SCHEMA);
      setOriginalSql(nextOriginal);
      setRewriteSql(nextRewrite);
      setUseRealChinook(false);
      void verifyWith({
        schemaDDL: CUSTOM_SCHEMA,
        originalSql: nextOriginal,
        rewriteSql: nextRewrite,
        useRealChinook: false,
      });
    },
    [clearResults, verifyWith],
  );

  useEffect(() => {
    let active = true;

    fetchHealth()
      .then((response) => {
        if (!active) return;
        setHealth(response);
        setHealthError(null);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setHealth(null);
        setHealthError(errorMessage(error));
      });

    fetchPresets()
      .then((response) => {
        if (!active) return;
        setPresets(response.presets);
        setChinookStats(response.chinook);
        setPresetsLoading(false);
        setPresetsError(null);
        const preset =
          response.presets.find((entry) => entry.id === DEFAULT_VERIFY_PRESET) ??
          response.presets[0];
        if (preset !== undefined) {
          applyPreset(preset);
        } else {
          applyCustomCase();
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        setPresetsLoading(false);
        setPresetsError(errorMessage(error));
        applyCustomCase();
      });

    return () => {
      active = false;
    };
  }, [applyCustomCase, applyPreset]);

  const handleModeChange = (next: Mode): void => {
    if (next === mode) return;
    const targetId = next === 'optimize' ? OPTIMIZE_PRESET : DEFAULT_VERIFY_PRESET;
    const preset = presets.find((entry) => entry.id === targetId);
    if (preset !== undefined) {
      applyPreset(preset);
      return;
    }
    setMode(next);
  };

  const handleSelectCase = (id: string): void => {
    if (id === CUSTOM_CASE_ID) {
      applyCustomCase();
      return;
    }
    const preset = presets.find((entry) => entry.id === id);
    if (preset !== undefined) applyPreset(preset);
  };

  const handleReset = (): void => {
    if (selectedId === CUSTOM_CASE_ID) {
      applyCustomCase();
      return;
    }
    if (selectedPreset !== null) applyPreset(selectedPreset, false);
  };

  const inputProblem = (requiresRewrite: boolean): string | null => {
    if (schemaDDL.trim().length === 0) return 'Schema DDL is required.';
    if (originalSql.trim().length === 0) return 'Original SQL is required.';
    if (requiresRewrite && rewriteSql.trim().length === 0) {
      return 'Candidate rewrite SQL is required.';
    }
    return null;
  };

  const handleVerify = (): void => {
    const problem = inputProblem(true);
    if (problem !== null) {
      setReport(null);
      setReportError(problem);
      return;
    }
    cegisSeq.current += 1;
    setCegis(null);
    void verifyWith({
      schemaDDL,
      originalSql,
      rewriteSql,
      useRealChinook: realFlag,
    });
  };

  const handleRepair = async (): Promise<void> => {
    const problem = inputProblem(true);
    if (problem !== null) {
      setReport(null);
      setReportError(problem);
      return;
    }
    const payload: RepairPayload = {
      schemaDDL,
      originalSql,
      rewriteSql,
      useRealChinook: realFlag,
    };
    const seq = ++cegisSeq.current;
    setCegis(startActivity('repair'));
    setReportError(null);
    try {
      await streamRepair(payload, (event) => {
        if (seq !== cegisSeq.current) return;
        setCegis((previous) =>
          previous !== null ? reduceCegisEvent(previous, event) : previous,
        );
        if (event.type === 'done') {
          const result = event.result;
          if (result === undefined) return;
          if (
            (result.status === 'REPAIRED_AND_VERIFIED' ||
              result.status === 'ALREADY_EQUIVALENT') &&
            result.finalReport !== null
          ) {
            setReport(result.finalReport);
            setReplay(null);
            setReplayError(null);
            setReportError(null);
          } else if (result.status === 'UNSUPPORTED') {
            if (result.initialReport !== null) {
              setReport(result.initialReport);
            } else {
              setReport(null);
              setReportError(
                result.errors.join(' ') || 'The repair request was rejected.',
              );
            }
          } else if (result.initialReport !== null) {
            // Repair failed: keep the original divergence and its witness on
            // screen so the failed CEGIS trace has evidence beside it.
            setReport(result.initialReport);
            const divergence = result.initialReport.firstDivergence;
            if (
              result.initialReport.verdict === 'DIVERGENT' &&
              divergence !== null
            ) {
              void replayFor(divergence, {
                schemaDDL,
                originalSql,
                rewriteSql,
              });
            }
          }
        }
      });
      if (seq === cegisSeq.current) {
        setCegis((previous) =>
          previous !== null
            ? {
                ...previous,
                streaming: false,
                finishedAt: previous.finishedAt ?? Date.now(),
              }
            : previous,
        );
      }
    } catch (error) {
      if (seq !== cegisSeq.current) return;
      setCegis((previous) =>
        previous !== null
          ? {
              ...previous,
              streaming: false,
              finishedAt: Date.now(),
              error: errorMessage(error),
            }
          : previous,
      );
    }
  };

  const handleOptimize = async (): Promise<void> => {
    const problem = inputProblem(false);
    if (problem !== null) {
      setReport(null);
      setReportError(problem);
      return;
    }
    const payload: OptimizePayload = {
      schemaDDL,
      originalSql,
      useRealChinook: realFlag,
    };
    const seq = ++cegisSeq.current;
    setCegis(startActivity('optimize'));
    setReport(null);
    setReportError(null);
    setReplay(null);
    setReplayError(null);
    setRewriteSql('');
    try {
      await streamOptimize(payload, (event) => {
        if (seq !== cegisSeq.current) return;
        setCegis((previous) =>
          previous !== null ? reduceCegisEvent(previous, event) : previous,
        );
        if (event.type === 'done') {
          const result = event.optimizeResult;
          if (result === undefined) return;
          if (result.best !== null && result.best.finalSql !== null) {
            setRewriteSql(formatSqlForDisplay(result.best.finalSql));
            if (result.best.finalReport !== null) {
              setReport(result.best.finalReport);
              setReportError(null);
            }
          } else {
            setReport(null);
            setReportError(
              result.errors.join(' ') ||
                'Optimize and prove finished without a verified improvement.',
            );
          }
        }
      });
      if (seq === cegisSeq.current) {
        setCegis((previous) =>
          previous !== null
            ? {
                ...previous,
                streaming: false,
                finishedAt: previous.finishedAt ?? Date.now(),
              }
            : previous,
        );
      }
    } catch (error) {
      if (seq !== cegisSeq.current) return;
      setCegis((previous) =>
        previous !== null
          ? {
              ...previous,
              streaming: false,
              finishedAt: Date.now(),
              error: errorMessage(error),
            }
          : previous,
      );
    }
  };

  const handleReplay = (): void => {
    const divergence = report?.firstDivergence ?? null;
    if (divergence === null) return;
    void replayFor(divergence, { schemaDDL, originalSql, rewriteSql });
  };

  const handleApplyRepair = (): void => {
    const repairedSql = cegis?.repairResult?.repairedSql ?? null;
    if (repairedSql === null) return;
    const formatted = formatSqlForDisplay(repairedSql);
    setRewriteSql(formatted);
    void verifyWith({
      schemaDDL,
      originalSql,
      rewriteSql: formatted,
      useRealChinook: realFlag,
    });
  };

  const busy: BusyKind = verifying
    ? 'verify'
    : cegis?.streaming === true
      ? cegis.kind
      : replayLoading
        ? 'replay'
        : null;

  const repairing = cegis?.kind === 'repair' && cegis.streaming;
  const optimizing = cegis?.kind === 'optimize' && cegis.streaming;

  const repairedSql =
    cegis?.repairResult?.status === 'REPAIRED_AND_VERIFIED'
      ? cegis.repairResult.repairedSql
      : null;
  const applyAvailable =
    repairedSql !== null &&
    rewriteSql.replace(/\s+/g, ' ').trim() !== repairedSql.replace(/\s+/g, ' ').trim();

  const fixed =
    mode === 'verify' &&
    repairedSql !== null &&
    !applyAvailable &&
    report?.verdict === 'EQUIVALENT_BOUNDED';

  const intro =
    mode === 'optimize'
      ? 'Start with one slow SQL query, generate faster rewrites with Fireworks Nexus, and verify every edge case in DuckDB.'
      : 'Check if a rewritten SQL query silently breaks your results, see the smallest example that proves it, and fix it in one click.';

  const flow = (() => {
    const verified = report?.verdict === 'EQUIVALENT_BOUNDED';
    const step2Label =
      mode === 'optimize'
        ? '2. Generate faster SQL'
        : report !== null && report.verdict !== 'DIVERGENT'
          ? '2. Run DuckDB check'
          : '2. See the breaking example';
    const repairRunning = cegis?.kind === 'repair' && cegis.streaming;
    const optimizeRunning = cegis?.kind === 'optimize' && cegis.streaming;
    let first: FlowStep['state'] = 'todo';
    let second: FlowStep['state'] = 'todo';
    let third: FlowStep['state'] = 'todo';
    if (verifying) {
      first = 'done';
      second = 'active';
    } else if (repairRunning) {
      first = 'done';
      second = 'done';
      third = 'active';
    } else if (optimizeRunning) {
      first = 'done';
      second = 'active';
    } else if (report === null) {
      first = 'active';
    } else if (verified) {
      first = 'done';
      second = 'done';
      third = 'done';
    } else {
      first = 'done';
      second = 'active';
    }
    return [
      { label: '1. Pick or paste SQL', state: first },
      { label: step2Label, state: second },
      { label: '3. Auto-fix & verify', state: third },
    ] satisfies FlowStep[];
  })();

  const optimizeSummary =
    mode === 'optimize' && report?.verdict === 'EQUIVALENT_BOUNDED'
      ? `Verified equivalent with ${divergenceCount(report.divergences)} across ${formatNumber(
          report.universesRun,
        )} / ${formatNumber(report.universesRequested)} universes${
          report.benchmark !== null
            ? `, ${formatSpeedup(report.benchmark.speedup)} faster on Chinook`
            : ''
        }.`
      : null;

  const caseSummary = (() => {
    if (presetsLoading) {
      return 'Loading example cases and real Chinook statistics.';
    }
    if (selectedId === CUSTOM_CASE_ID) {
      return 'Paste your own schema and queries, or try a starter below.';
    }
    if (selectedPreset !== null) {
      return selectedPreset.mode === 'optimize'
        ? OPTIMIZE_CASE_SUMMARY
        : selectedPreset.description;
    }
    if (presetsError !== null) {
      return 'The example list could not be loaded. Custom SQL is still available.';
    }
    return 'Pick an example to load its schema and SQL pair.';
  })();

  return (
    <div className="app">
      <TopBar
        mode={mode}
        onModeChange={handleModeChange}
        health={health}
        healthError={healthError}
        chinookInvoiceRows={chinookInvoiceRows}
      />
      <CaseBar
        mode={mode}
        intro={intro}
        flow={flow}
        presets={presets}
        presetsLoading={presetsLoading}
        presetsError={presetsError}
        selectedId={selectedId}
        onSelect={handleSelectCase}
        caseSummary={caseSummary}
        showRealChinookToggle={showRealChinookToggle}
        useRealChinook={useRealChinook}
        onUseRealChinookChange={setUseRealChinook}
        schemaDDL={schemaDDL}
        onSchemaDDLChange={setSchemaDDL}
        onReset={handleReset}
        onLoadCustomStarter={applyCustomStarter}
      />
      <main className="app-main">
        <SqlWorkbench
          mode={mode}
          originalSql={originalSql}
          rewriteSql={rewriteSql}
          onOriginalSqlChange={setOriginalSql}
          onRewriteSqlChange={setRewriteSql}
          busy={busy}
          verifying={verifying}
          repairing={repairing}
          optimizing={optimizing}
          fixed={fixed}
          onVerify={handleVerify}
          onRepair={() => void handleRepair()}
          onOptimize={() => void handleOptimize()}
          onApplyRepair={handleApplyRepair}
          applyAvailable={applyAvailable}
          optimizeSummary={optimizeSummary}
        />
        <WitnessStage
          report={report}
          error={reportError}
          verifying={verifying}
          replay={replay}
          replayLoading={replayLoading}
          replayError={replayError}
          onReplay={handleReplay}
          onRepair={() => void handleRepair()}
          busy={busy !== null}
          chinookInvoiceRows={chinookInvoiceRows}
          originalSql={originalSql}
          rewriteSql={rewriteSql}
          fixed={fixed}
        />
        {cegis !== null && (
          <CegisPanel
            activity={cegis}
            onApplyRepair={handleApplyRepair}
            applied={fixed}
          />
        )}
      </main>
      <footer className="footer">
        <div className="shell footer-inner">
          <span>
            RewriteWitness is a bounded equivalence prover, not a universal theorem
            prover. Every verdict above is tied to a live DuckDB run.
          </span>
          <span className="footer-meta">
            {presets.length > 0
              ? `${formatNumber(presets.length)} curated cases loaded`
              : 'Cases load from the local API'}
          </span>
        </div>
      </footer>
    </div>
  );
}
