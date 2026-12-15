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
  formatDuration,
  formatMs,
  formatMsPrecise,
  formatNumber,
  formatSpeedup,
  formatSqlForDisplay,
  formatTokensPerSecond,
  formatUsdCompact,
  humanizeCategory,
} from '../format';

export interface CegisPanelProps {
  activity: CegisActivity;
  onApplyRepair: () => void;
  applied?: boolean;
}

function statusOf(activity: CegisActivity): { label: string; tone: string } {
  if (activity.streaming) return { label: 'Live', tone: 'status-live' };
  if (activity.error !== null) return { label: 'Stream error', tone: 'status-bad' };

  if (activity.kind === 'repair') {
    const result = activity.repairResult;
    if (result === null) return { label: 'No result', tone: 'status-warn' };
    switch (result.status) {
      case 'REPAIRED_AND_VERIFIED':
        return { label: 'Fixed and verified', tone: 'status-good' };
      case 'ALREADY_EQUIVALENT':
        return { label: 'Already matches', tone: 'status-good' };
      case 'REPAIR_FAILED':
        return { label: 'No verified fix', tone: 'status-bad' };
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
      return { label: 'Faster SQL verified', tone: 'status-good' };
    case 'NO_VERIFIED_IMPROVEMENT':
      return { label: 'No faster verified SQL', tone: 'status-warn' };
    case 'UNSUPPORTED':
      return { label: 'Unsupported', tone: 'status-warn' };
    case 'ERROR':
      return { label: 'Error', tone: 'status-warn' };
    default:
      return { label: result.status, tone: 'status-warn' };
  }
}

function liveStatus(activity: CegisActivity): string {
  if (activity.error !== null) return activity.error;
  const lastRound = activity.rounds[activity.rounds.length - 1];
  const candidates = activity.rounds.reduce(
    (total, round) => total + round.candidates.length,
    0,
  );

  if (activity.kind === 'repair') {
    if (activity.rounds.length === 0) {
      return 'Asking Fireworks Nexus for a fix...';
    }
    if (lastRound !== undefined && lastRound.candidates.length === 0) {
      return 'Fireworks Nexus proposed a fix. Testing it in DuckDB...';
    }
    return `Testing candidate #${candidates} in DuckDB across the generated databases...`;
  }

  if (activity.rounds.length === 0) {
    return 'Asking Fireworks Nexus for faster rewrites...';
  }
  if (lastRound !== undefined && lastRound.candidates.length === 0) {
    return 'Testing a faster rewrite in DuckDB...';
  }
  return `Testing faster candidate #${candidates} in DuckDB across the generated databases...`;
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
              )} / ${formatNumber(
                entry.finalReport.realDataset.rewriteRowCount,
              )} rows`}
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

export default function CegisPanel({
  activity,
  onApplyRepair,
  applied = false,
}: CegisPanelProps) {
  const status = statusOf(activity);
  const summary = activityTelemetry(activity);
  const repairResult = activity.repairResult;
  const optimizeResult = activity.optimizeResult;
  const rootCause =
    optimizeResult?.rootCauseSummary ??
    repairResult?.rounds[0]?.rootCauseSummary ??
    activity.rootCauseSummary;

  const repaired =
    repairResult !== null &&
    repairResult.status === 'REPAIRED_AND_VERIFIED' &&
    repairResult.repairedSql !== null;
  const alreadyEquivalent = repairResult?.status === 'ALREADY_EQUIVALENT';
  const optimizeProven =
    optimizeResult !== null &&
    optimizeResult.status === 'OPTIMIZED_AND_PROVEN' &&
    optimizeResult.best !== null &&
    optimizeResult.best.finalReport !== null;
  const success = repaired || alreadyEquivalent === true || optimizeProven;
  const failed = !activity.streaming && !success;
  const unsupported =
    repairResult?.status === 'UNSUPPORTED' ||
    optimizeResult?.status === 'UNSUPPORTED';

  const runErrors = [
    ...(activity.error !== null ? [activity.error] : []),
    ...(repairResult?.errors ?? []),
    ...(optimizeResult?.errors ?? []),
  ];

  const finalRounds = repairResult?.rounds.length ?? 0;
  const liveRounds = activity.rounds.length;
  const roundsCount = Math.max(finalRounds, liveRounds);
  const candidatesTested =
    activity.kind === 'repair'
      ? (repairResult?.rounds.reduce(
          (total, round) => total + round.candidates.length,
          0,
        ) ?? activity.rounds.reduce(
          (total, round) => total + round.candidates.length,
          0,
        ))
      : (optimizeResult?.candidates.length ??
        activity.rounds.reduce(
          (total, round) => total + round.candidates.length,
          0,
        ));
  const candidateWord = candidatesTested === 1 ? 'candidate' : 'candidates';
  const traceSummary =
    activity.kind === 'repair'
      ? `Inspect step-by-step verification log (${roundsCount} ${
          roundsCount === 1 ? 'round' : 'rounds'
        }, ${candidatesTested} ${candidateWord} tested)`
      : `Inspect step-by-step verification log (${candidatesTested} ${candidateWord} tested)`;

  const [traceOpen, setTraceOpen] = useState(activity.streaming || failed);
  useEffect(() => {
    setTraceOpen(activity.streaming || failed);
  }, [activity.streaming, failed]);

  const bannerTone = activity.streaming
    ? 'cegis-banner-live'
    : success
      ? 'cegis-banner-good'
      : activity.error !== null ||
          repairResult?.status === 'REPAIR_FAILED' ||
          optimizeResult?.status === 'ERROR'
        ? 'cegis-banner-bad'
        : 'cegis-banner-warn';

  const title =
    activity.kind === 'repair'
      ? activity.streaming
        ? 'Fireworks Nexus is fixing your SQL'
        : 'Fireworks Nexus fix'
      : activity.streaming
        ? 'Fireworks Nexus is finding a faster query'
        : 'Fireworks Nexus speed-up';

  return (
    <section className="cegis-panel" aria-live="polite" aria-label="CEGIS telemetry">
      <div className="shell">
        <div className={`cegis-banner ${bannerTone}`}>
          <div className="cegis-head">
            <div>
              <h2 className="cegis-title">{title}</h2>
              <p className="cegis-lede">
                Every number below is measured from the Fireworks Nexus calls and
                DuckDB checks in this run.
              </p>
            </div>
            <span className={`status-chip ${status.tone}`}>{status.label}</span>
          </div>

          {activity.streaming && (
            <>
              <p className="cegis-live-line">{liveStatus(activity)}</p>
              <div
                className="progress"
                role="progressbar"
                aria-label="Fireworks Nexus working"
              >
                <span />
              </div>
            </>
          )}

          {!activity.streaming &&
            repairResult !== null &&
            repairResult.status === 'REPAIRED_AND_VERIFIED' &&
            repairResult.repairedSql !== null && (
              <div className="cegis-fixed">
                <div className="cegis-fixed-head">
                  <h3>Fixed SQL</h3>
                  <button
                    type="button"
                    className="btn btn-accept"
                    onClick={onApplyRepair}
                    disabled={applied}
                  >
                    {applied ? 'Fixed SQL applied' : 'Use fixed SQL'}
                  </button>
                </div>
                <pre className="code-block">
                  {formatSqlForDisplay(repairResult.repairedSql)}
                </pre>
                {rootCause !== null && rootCause.length > 0 && (
                  <p className="cegis-root-cause">{rootCause}</p>
                )}
                {repairResult.finalReport !== null && (
                  <p className="cegis-summary-note">
                    Verified in DuckDB across{' '}
                    {formatNumber(repairResult.finalReport.universesRun)} /{' '}
                    {formatNumber(repairResult.finalReport.universesRequested)}{' '}
                    databases with{' '}
                    {divergenceCount(repairResult.finalReport.divergences)}.
                  </p>
                )}
              </div>
            )}

          {!activity.streaming && alreadyEquivalent === true && (
            <p className="cegis-summary-note">
              These queries already match. No fix was needed, so no repair call was
              made.
            </p>
          )}

          {!activity.streaming &&
            optimizeResult !== null &&
            optimizeResult.status === 'OPTIMIZED_AND_PROVEN' &&
            optimizeResult.best !== null &&
            optimizeResult.best.finalReport !== null && (
              <div className="cegis-fixed">
                <div className="cegis-fixed-head">
                  <h3>Faster verified SQL</h3>
                  {optimizeResult.best.speedup !== null && (
                    <span className="status-chip status-good">
                      {formatSpeedup(optimizeResult.best.speedup)} faster
                    </span>
                  )}
                </div>
                <pre className="code-block">
                  {formatSqlForDisplay(optimizeResult.best.finalSql ?? '')}
                </pre>
                {rootCause !== null && rootCause.length > 0 && (
                  <p className="cegis-root-cause">{rootCause}</p>
                )}
                <p className="cegis-summary-note">
                  Verified in DuckDB across{' '}
                  {formatNumber(optimizeResult.best.finalReport.universesRun)} /{' '}
                  {formatNumber(optimizeResult.best.finalReport.universesRequested)}{' '}
                  databases with{' '}
                  {divergenceCount(optimizeResult.best.finalReport.divergences)}.
                  {optimizeResult.benchmark !== null &&
                    ` Benchmark: ${formatMsPrecise(
                      optimizeResult.benchmark.origMs,
                    )} ms original vs ${formatMsPrecise(
                      optimizeResult.benchmark.rewriteMs,
                    )} ms rewrite over ${formatNumber(
                      optimizeResult.benchmark.runs,
                    )} runs.`}
                </p>
              </div>
            )}

          {failed && (
            <p className="cegis-summary-note">
              {unsupported
                ? 'The verifier blocked this query for safety, so no Nexus repair was attempted.'
                : activity.error !== null
                  ? `The run stopped: ${activity.error}`
                  : activity.kind === 'repair'
                    ? 'Fireworks Nexus could not find a verified fix. The bug and its witness are still shown above.'
                    : 'No faster SQL passed verification. Your original query is unchanged.'}
            </p>
          )}
        </div>

        <div className="metrics cegis-metrics">
          <div className="metric">
            <span className="metric-label">Model</span>
            <span className="metric-value metric-value-wrap">
              {summary.modelsUsed.length > 0
                ? summary.modelsUsed.join(', ')
                : activity.streaming
                  ? 'pending'
                  : 'none'}
            </span>
            <span className="metric-note">
              {formatNumber(summary.totalCalls)} Nexus API call
              {summary.totalCalls === 1 ? '' : 's'}
            </span>
          </div>
          <div className="metric">
            <span className="metric-label">Time</span>
            <span className="metric-value">
              {summary.totalCalls === 0 && activity.streaming
                ? 'pending'
                : formatDuration(summary.totalLatencyMs)}
            </span>
            <span className="metric-note">
              {formatMs(summary.totalLatencyMs)} ms total Nexus latency
            </span>
          </div>
          <div className="metric">
            <span className="metric-label">Speed</span>
            <span className="metric-value">
              {formatTokensPerSecond(summary.avgTokensPerSecond)}
            </span>
            <span className="metric-note">completion tokens per second</span>
          </div>
          <div className="metric">
            <span className="metric-label">Cost</span>
            <span className="metric-value">
              {formatUsdCompact(summary.totalCostUsd)}
            </span>
            <span className="metric-note">USD reported by Nexus usage</span>
          </div>
        </div>

        <details
          className="cegis-trace"
          open={traceOpen}
          onToggle={(event) => setTraceOpen(event.currentTarget.open)}
        >
          <summary>{traceSummary}</summary>
          <div className="cegis-trace-body">
            {activity.kind === 'repair' &&
              repairResult !== null &&
              repairResult.rounds.length > 0 && (
                <div className="round-list">
                  {repairResult.rounds.map((round) => (
                    <RoundCard
                      key={round.round}
                      round={finalRound(round)}
                      total={repairResult.rounds.length}
                    />
                  ))}
                </div>
              )}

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

            {activity.kind === 'optimize' &&
              optimizeResult !== null &&
              optimizeResult.candidates.length > 0 && (
                <div className="opt-candidate-list">
                  {optimizeResult.candidates.map((entry, index) => (
                    <OptimizeCandidateCard
                      key={`${entry.label}-${index}`}
                      entry={entry}
                    />
                  ))}
                </div>
              )}

            {activity.kind === 'repair' &&
              repairResult === null &&
              activity.rounds.length === 0 && (
                <p className="panel-note">
                  Waiting for the first Fireworks Nexus response.
                </p>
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
        </details>
      </div>
    </section>
  );
}
