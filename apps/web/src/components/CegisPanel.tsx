import { useEffect, useState } from 'react';
import type {
  CegisCandidateAttempt,
  CegisRound,
  OptimizeCandidateResult,
} from '@rewritewitness/nexus';
import type { CegisActivity, LiveRound } from '../cegisLive';
import { activityTelemetry } from '../cegisLive';
import {
  divergenceCount,
  formatInteger,
  formatMs,
  formatMsPrecise,
  formatNumber,
  formatSpeedup,
  formatSqlForDisplay,
  formatTokensPerSecond,
  formatUsd,
  humanizeCategory,
} from '../format';

export interface CegisPanelProps {
  activity: CegisActivity;
  onApplyRepair: () => void;
}

function statusOf(activity: CegisActivity): { label: string; tone: string } {
  if (activity.streaming) return { label: 'Streaming live', tone: 'status-live' };
  if (activity.error !== null) return { label: 'Stream error', tone: 'status-bad' };

  if (activity.kind === 'repair') {
    const result = activity.repairResult;
    if (result === null) return { label: 'No result', tone: 'status-warn' };
    switch (result.status) {
      case 'REPAIRED_AND_VERIFIED':
        return { label: 'Repaired and verified', tone: 'status-good' };
      case 'ALREADY_EQUIVALENT':
        return { label: 'Already equivalent', tone: 'status-good' };
      case 'REPAIR_FAILED':
        return { label: 'Repair failed', tone: 'status-bad' };
      case 'UNSUPPORTED':
        return { label: 'Unsupported', tone: 'status-warn' };
      case 'ERROR':
        return { label: 'Error', tone: 'status-warn' };
      default:
        return { label: result.status, tone: 'status-warn' };
    }
  }

  const result = activity.optimizeResult;
  if (result === null) return { label: 'No result', tone: 'status-warn' };
  switch (result.status) {
    case 'OPTIMIZED_AND_PROVEN':
      return { label: 'Optimized and proven', tone: 'status-good' };
    case 'NO_VERIFIED_IMPROVEMENT':
      return { label: 'No verified improvement', tone: 'status-warn' };
    case 'UNSUPPORTED':
      return { label: 'Unsupported', tone: 'status-warn' };
    case 'ERROR':
      return { label: 'Error', tone: 'status-warn' };
    default:
      return { label: result.status, tone: 'status-warn' };
  }
}

function LiveElapsed({ activity }: { activity: CegisActivity }) {
  const [, setTick] = useState(0);
  const running = activity.streaming && activity.finishedAt === null;

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      setTick((value) => value + 1);
    }, 250);
    return () => window.clearInterval(timer);
  }, [running]);

  const elapsed = (activity.finishedAt ?? Date.now()) - activity.startedAt;
  return <>{formatInteger(Math.max(0, elapsed))} ms</>;
}

function TelemetryGrid({ activity }: { activity: CegisActivity }) {
  const summary = activityTelemetry(activity);
  return (
    <div className="metrics cegis-metrics">
      <div className="metric">
        <span className="metric-label">Routed models</span>
        <span className="metric-value metric-value-mono metric-value-wrap">
          {summary.modelsUsed.length > 0
            ? summary.modelsUsed.join(', ')
            : activity.streaming
              ? 'awaiting first call'
              : 'none'}
        </span>
        <span className="metric-note">
          {formatNumber(summary.totalCalls)} Nexus API call
          {summary.totalCalls === 1 ? '' : 's'}
        </span>
      </div>
      <div className="metric">
        <span className="metric-label">Wall clock</span>
        <span className="metric-value">
          <LiveElapsed activity={activity} />
        </span>
        <span className="metric-note">
          {formatMs(summary.totalLatencyMs)} ms total Nexus call latency
        </span>
      </div>
      <div className="metric">
        <span className="metric-label">Throughput</span>
        <span className="metric-value">{formatTokensPerSecond(summary.avgTokensPerSecond)}</span>
        <span className="metric-note">completion tokens over measured call latency</span>
      </div>
      <div className="metric">
        <span className="metric-label">Total tokens</span>
        <span className="metric-value">
          {formatNumber(summary.totalPromptTokens + summary.totalCompletionTokens)}
        </span>
        <span className="metric-note">
          {formatNumber(summary.totalPromptTokens)} prompt +{' '}
          {formatNumber(summary.totalCompletionTokens)} completion
        </span>
      </div>
      <div className="metric">
        <span className="metric-label">Measured cost</span>
        <span className="metric-value">{formatUsd(summary.totalCostUsd)}</span>
        <span className="metric-note">USD reported by Nexus usage</span>
      </div>
    </div>
  );
}

function AttemptChecks({ attempt }: { attempt: CegisCandidateAttempt }) {
  return (
    <div className="attempt-checks">
      <span className={attempt.safetyOk ? 'check-ok' : 'check-bad'}>
        {attempt.safetyOk
          ? 'SQL safety validator passed'
          : `SQL safety rejected: ${attempt.safetyErrors.join(' ')}`}
      </span>
      {attempt.safetyOk && (
        <span className={attempt.passedWitnesses ? 'check-ok' : 'check-bad'}>
          {attempt.passedWitnesses
            ? 'Witness replay passed'
            : `Witness replay failed: ${attempt.witnessFailure ?? 'still diverges'}`}
        </span>
      )}
      {attempt.report !== null && (
        <span
          className={
            attempt.report.verdict === 'EQUIVALENT_BOUNDED' ? 'check-ok' : 'check-bad'
          }
        >
          {attempt.report.verdict === 'EQUIVALENT_BOUNDED'
            ? `DuckDB verified ${formatNumber(
                attempt.report.universesRun,
              )} / ${formatNumber(
                attempt.report.universesRequested,
              )} universes with ${divergenceCount(attempt.report.divergences)}`
            : `DuckDB verdict ${attempt.report.verdict} with ${divergenceCount(
                attempt.report.divergences,
              )}`}
        </span>
      )}
      {!attempt.structurallyDistinctFromOriginal && (
        <span className="check-note">Candidate is the original query verbatim</span>
      )}
    </div>
  );
}

function RoundCard({ round, total }: { round: CegisRoundLike; total: number }) {
  return (
    <article className="round-card">
      <header className="round-head">
        <div className="round-title">
          <h4>
            Round {round.round} of {total}
          </h4>
          {round.telemetry !== null && (
            <span className="round-meta">
              {round.telemetry.model} / {formatMs(round.telemetry.latencyMs)} ms /{' '}
              {formatTokensPerSecond(round.telemetry.tokensPerSecond)}
            </span>
          )}
        </div>
        <span
          className={`status-chip ${
            round.accepted === true ? 'status-good' : 'status-neutral'
          }`}
        >
          {round.accepted === true ? 'Candidate accepted' : 'No candidate accepted'}
        </span>
      </header>
      {round.rootCauseSummary !== null && round.rootCauseSummary.length > 0 && (
        <p className="round-root-cause">{round.rootCauseSummary}</p>
      )}
      {round.candidates.length === 0 ? (
        <p className="panel-note">No candidate returned in this round yet.</p>
      ) : (
        <ul className="attempt-list">
          {round.candidates.map((attempt, index) => (
            <li
              key={`${attempt.label}-${index}`}
              className={`attempt ${attempt.verified ? 'attempt-ok' : 'attempt-bad'}`}
            >
              <div className="attempt-head">
                <span className="attempt-label">{attempt.label}</span>
                <span className="attempt-strategy">{attempt.strategy}</span>
              </div>
              <AttemptChecks attempt={attempt} />
            </li>
          ))}
        </ul>
      )}
      {round.acceptedLabel !== null && (
        <p className="round-accepted">
          Accepted candidate: {round.acceptedLabel}. It passed every accumulated
          witness and the full DuckDB verification.
        </p>
      )}
      {round.newWitnessIndex !== null && (
        <p className="round-witness">
          New counterexample W_{round.newWitnessIndex + 1} captured and added to the
          CEGIS witness set.
        </p>
      )}
    </article>
  );
}

interface CegisRoundLike {
  round: number;
  rootCauseSummary: string | null;
  telemetry: CegisRound['nexus'];
  candidates: CegisCandidateAttempt[];
  accepted: boolean | null;
  acceptedLabel: string | null;
  newWitnessIndex: number | null;
}

function finalRound(round: CegisRound): CegisRoundLike {
  return {
    round: round.round,
    rootCauseSummary: round.rootCauseSummary,
    telemetry: round.nexus,
    candidates: round.candidates,
    accepted: round.acceptedCandidateLabel !== null,
    acceptedLabel: round.acceptedCandidateLabel,
    newWitnessIndex: round.newWitnessIndex,
  };
}

function LiveRoundCard({ round, total }: { round: LiveRound; total: number }) {
  return (
    <article className="round-card">
      <header className="round-head">
        <div className="round-title">
          <h4>
            Round {round.round} of {total}
          </h4>
          {round.telemetry !== null && (
            <span className="round-meta">
              {round.telemetry.model} / {formatMs(round.telemetry.latencyMs)} ms /{' '}
              {formatTokensPerSecond(round.telemetry.tokensPerSecond)}
            </span>
          )}
        </div>
        <span
          className={`status-chip ${
            round.accepted === true ? 'status-good' : 'status-neutral'
          }`}
        >
          {round.accepted === null
            ? 'In progress'
            : round.accepted
              ? 'Candidate accepted'
              : 'No candidate accepted'}
        </span>
      </header>
      {round.rootCauseSummary !== null && (
        <p className="round-root-cause">{round.rootCauseSummary}</p>
      )}
      {round.candidates.length > 0 && (
        <ul className="attempt-list">
          {round.candidates.map((candidate, index) => (
            <li
              key={`${candidate.label}-${index}`}
              className={`attempt ${
                candidate.verified ? 'attempt-ok' : 'attempt-bad'
              }`}
            >
              <div className="attempt-head">
                <span className="attempt-label">{candidate.label}</span>
                <span className="attempt-strategy">{candidate.strategy}</span>
              </div>
              <div className="attempt-checks">
                <span className={candidate.verified ? 'check-ok' : 'check-bad'}>
                  {candidate.detail ??
                    (candidate.verified ? 'DuckDB verified' : 'DuckDB rejected')}
                </span>
                {candidate.verdict !== null && (
                  <span className="check-note">Verdict {candidate.verdict}</span>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {round.newWitnessCaptured && (
        <p className="round-witness">
          New counterexample W_{round.witnessesKnown} captured and added to the CEGIS
          witness set.
        </p>
      )}
    </article>
  );
}

function OptimizeCandidateCard({ entry }: { entry: OptimizeCandidateResult }) {
  const initialDivergence = entry.report?.firstDivergence ?? null;
  return (
    <article
      className={`opt-candidate ${entry.repaired ? 'opt-candidate-repaired' : ''}`}
    >
      <header className="round-head">
        <div className="round-title">
          <h4>{entry.label}</h4>
          <span className="round-meta">{entry.strategy}</span>
        </div>
        <span
          className={`status-chip ${
            entry.finalSql !== null ? 'status-good' : 'status-neutral'
          }`}
        >
          {entry.finalSql !== null ? 'Verified candidate' : 'Not accepted'}
        </span>
      </header>

      {entry.repaired && initialDivergence !== null && entry.finalReport !== null && (
        <div className="repair-highlight">
          DuckDB caught an edge-case bug in this fast candidate:{' '}
          {humanizeCategory(initialDivergence.diff.category)}. CEGIS repaired it before
          acceptance. Final proof: {formatNumber(entry.finalReport.universesRun)} /{' '}
          {formatNumber(entry.finalReport.universesRequested)} universes with{' '}
          {divergenceCount(entry.finalReport.divergences)}
          {entry.speedup !== null &&
            ` and a measured ${formatSpeedup(entry.speedup)} speedup on Chinook`}
          .
        </div>
      )}

      <div className="attempt-checks">
        <span className={entry.safetyOk ? 'check-ok' : 'check-bad'}>
          {entry.safetyOk
            ? 'SQL safety validator passed'
            : `SQL safety rejected: ${entry.safetyErrors.join(' ')}`}
        </span>
        {entry.report !== null && (
          <span
            className={
              entry.report.verdict === 'EQUIVALENT_BOUNDED' ? 'check-ok' : 'check-bad'
            }
          >
            Initial DuckDB verdict {entry.report.verdict}
            {entry.report.verdict !== 'EQUIVALENT_BOUNDED' &&
              ` with ${divergenceCount(entry.report.divergences)}`}
          </span>
        )}
        {entry.finalReport !== null && (
          <span className="check-ok">
            Final DuckDB proof: {formatNumber(entry.finalReport.universesRun)} /{' '}
            {formatNumber(entry.finalReport.universesRequested)} universes,{' '}
            {divergenceCount(entry.finalReport.divergences)}
            {entry.finalReport.realDataset !== null &&
              entry.finalReport.realDataset.available &&
              `, real Chinook ${formatNumber(
                entry.finalReport.realDataset.origRowCount,
              )} / ${formatNumber(entry.finalReport.realDataset.rewriteRowCount)} rows`}
          </span>
        )}
        {entry.speedup !== null && (
          <span className="check-ok">
            Measured benchmark {formatSpeedup(entry.speedup)} faster
          </span>
        )}
      </div>

      {entry.cegis !== null && entry.cegis.rounds.length > 0 && (
        <details className="nested-cegis">
          <summary>CEGIS repair trace for this candidate</summary>
          <div className="nested-rounds">
            {entry.cegis.rounds.map((round) => (
              <div key={round.round} className="nested-round">
                <p className="nested-round-title">
                  Round {round.round}: {round.rootCauseSummary}
                </p>
                <p className="nested-round-meta">
                  {round.candidates.length} candidate
                  {round.candidates.length === 1 ? '' : 's'} attempted.{' '}
                  {round.acceptedCandidateLabel !== null
                    ? `Accepted ${round.acceptedCandidateLabel}.`
                    : round.newWitnessIndex !== null
                      ? `Captured witness W_${round.newWitnessIndex + 1}.`
                      : 'No candidate accepted.'}
                </p>
              </div>
            ))}
          </div>
        </details>
      )}
    </article>
  );
}

export default function CegisPanel({ activity, onApplyRepair }: CegisPanelProps) {
  const status = statusOf(activity);
  const title =
    activity.kind === 'repair'
      ? 'Fireworks Nexus CEGIS repair trace'
      : 'Fireworks Nexus Optimize and Prove trace';

  const repairResult = activity.repairResult;
  const optimizeResult = activity.optimizeResult;
  const rootCause =
    optimizeResult?.rootCauseSummary ??
    repairResult?.rounds[0]?.rootCauseSummary ??
    activity.rootCauseSummary;
  const applyAvailable =
    repairResult !== null &&
    repairResult.status === 'REPAIRED_AND_VERIFIED' &&
    repairResult.repairedSql !== null;

  const runErrors = [
    ...(activity.error !== null ? [activity.error] : []),
    ...(repairResult?.errors ?? []),
    ...(optimizeResult?.errors ?? []),
  ];

  return (
    <section className="cegis-panel" aria-live="polite" aria-label="CEGIS telemetry">
      <div className="shell">
        <div className="cegis-head">
          <div>
            <h2 className="cegis-title">{title}</h2>
            <p className="cegis-lede">
              Every number below is measured from the Fireworks Nexus calls and DuckDB
              checks in this run.
            </p>
          </div>
          <span className={`status-chip ${status.tone}`}>{status.label}</span>
        </div>

        <TelemetryGrid activity={activity} />

        {rootCause !== null && rootCause.length > 0 && (
          <p className="cegis-root-cause">{rootCause}</p>
        )}

        {activity.kind === 'repair' && repairResult !== null && (
          <div className="cegis-result">
            {repairResult.status === 'ALREADY_EQUIVALENT' && (
              <p className="panel-note">
                No CEGIS round was needed. The pair was already bounded-equivalent, so
                no Nexus repair call was made.
              </p>
            )}
            {repairResult.status === 'REPAIRED_AND_VERIFIED' &&
              repairResult.repairedSql !== null && (
                <div className="repaired-block">
                  <div className="repaired-head">
                    <h3>Verified repaired SQL</h3>
                    <button
                      type="button"
                      className="btn btn-accept"
                      onClick={onApplyRepair}
                      disabled={!applyAvailable}
                    >
                      Apply repaired SQL to editor
                    </button>
                  </div>
                  <pre className="code-block">{formatSqlForDisplay(repairResult.repairedSql)}</pre>
                  {repairResult.finalReport !== null && (
                    <p className="repaired-proof">
                      Final proof: {formatNumber(repairResult.finalReport.universesRun)}{' '}
                      / {formatNumber(repairResult.finalReport.universesRequested)}{' '}
                      universes with{' '}
                      {divergenceCount(repairResult.finalReport.divergences)} in{' '}
                      {formatMs(repairResult.finalReport.elapsedMs)} ms.
                      {repairResult.finalReport.realDataset !== null &&
                        repairResult.finalReport.realDataset.available &&
                        ` Real Chinook rows: ${formatNumber(
                          repairResult.finalReport.realDataset.origRowCount,
                        )} original / ${formatNumber(
                          repairResult.finalReport.realDataset.rewriteRowCount,
                        )} rewrite.`}
                    </p>
                  )}
                </div>
              )}
          </div>
        )}

        {activity.kind === 'optimize' && optimizeResult !== null && (
          <div className="cegis-result">
            {optimizeResult.best !== null && optimizeResult.best.finalReport !== null && (
              <div className="repaired-block">
                <div className="repaired-head">
                  <h3>Verified optimized SQL</h3>
                  {optimizeResult.best.speedup !== null && (
                    <span className="status-chip status-good">
                      {formatSpeedup(optimizeResult.best.speedup)} faster
                    </span>
                  )}
                </div>
                <pre className="code-block">{formatSqlForDisplay(optimizeResult.best.finalSql ?? '')}</pre>
                <p className="repaired-proof">
                  {formatNumber(optimizeResult.best.finalReport.universesRun)} /{' '}
                  {formatNumber(optimizeResult.best.finalReport.universesRequested)}{' '}
                  universes with{' '}
                  {divergenceCount(optimizeResult.best.finalReport.divergences)}.
                  {optimizeResult.benchmark !== null &&
                    ` Benchmark: ${formatMsPrecise(
                      optimizeResult.benchmark.origMs,
                    )} ms original versus ${formatMsPrecise(
                      optimizeResult.benchmark.rewriteMs,
                    )} ms rewrite over ${formatNumber(
                      optimizeResult.benchmark.runs,
                    )} runs.`}
                </p>
              </div>
            )}
            {optimizeResult.candidates.length > 0 && (
              <div className="opt-candidate-list">
                {optimizeResult.candidates.map((entry, index) => (
                  <OptimizeCandidateCard key={`${entry.label}-${index}`} entry={entry} />
                ))}
              </div>
            )}
          </div>
        )}

        {activity.kind === 'repair' && repairResult !== null
          ? repairResult.rounds.length > 0 && (
              <div className="round-list">
                {repairResult.rounds.map((round) => (
                  <RoundCard
                    key={round.round}
                    round={finalRound(round)}
                    total={repairResult.rounds.length}
                  />
                ))}
              </div>
            )
          : null}

        {activity.streaming && activity.rounds.length > 0 && (
          <div className="round-list">
            {activity.rounds.map((round) => (
              <LiveRoundCard
                key={round.round}
                round={round}
                total={round.totalRounds ?? activity.rounds.length}
              />
            ))}
          </div>
        )}

        {runErrors.length > 0 && (
          <div className="cegis-errors">
            <p className="scope-title">Run notes</p>
            <ul className="scope-list signal-list">
              {runErrors.map((message, index) => (
                <li key={`${message}-${index}`}>{message}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
