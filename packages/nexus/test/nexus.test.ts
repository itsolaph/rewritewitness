/**
 * Deterministic mocked-client tests for the CEGIS engine.
 *
 * The mock only supplies model *text*; every acceptance decision below is made
 * by the real DuckDB verifier and the real fail-closed SQL safety validator.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getPreset } from '../../core/src/index.js';
import {
  optimizeAndProve,
  parseJsonResponse,
  repairWithCegis,
  type CegisProgressEvent,
  type NexusChatMessage,
  type NexusChatResult,
  type NexusClient,
} from '../src/index.js';

const CHINOOK_SQLITE = resolve(process.cwd(), 'fixtures/Chinook_Sqlite.sqlite');

interface MockClient {
  client: NexusClient;
  calls: NexusChatMessage[][];
  readonly callCount: number;
}

function createMockClient(responses: readonly string[]): MockClient {
  const calls: NexusChatMessage[][] = [];
  let nextIndex = 0;

  const client: NexusClient = {
    async chat(messages: NexusChatMessage[]): Promise<NexusChatResult> {
      const index = nextIndex;
      nextIndex += 1;
      calls.push(
        messages.map((message) => ({
          role: message.role,
          content: message.content,
        })),
      );
      const text = responses[index];
      if (text === undefined) {
        throw new Error(
          `Mock Nexus received an unexpected call #${index + 1}; only ${responses.length} response(s) were queued.`,
        );
      }
      return {
        text,
        telemetry: {
          model: 'mock-nexus-model',
          latencyMs: 250,
          promptTokens: 800,
          completionTokens: 400,
          reasoningTokens: 32,
          cachedTokens: 64,
          tokensPerSecond: 1600,
          costUsd: 0.001,
        },
      };
    },
  };

  return {
    client,
    calls,
    get callCount() {
      return calls.length;
    },
  };
}

function proposal(
  rootCauseSummary: string,
  candidates: { label: string; strategy: string; sql: string }[],
): string {
  return JSON.stringify({ rootCauseSummary, candidates });
}

function userPrompt(call: NexusChatMessage[] | undefined): string {
  return call?.find((message) => message.role === 'user')?.content ?? '';
}

describe('parseJsonResponse', () => {
  it('parses raw JSON, fenced JSON, and JSON embedded in prose', () => {
    expect(parseJsonResponse<{ a: number }>('{"a":1}')).toEqual({ a: 1 });
    expect(
      parseJsonResponse<{ a: number }>('```json\n{"a":2}\n```'),
    ).toEqual({ a: 2 });
    expect(
      parseJsonResponse<{ a: number }>(
        'Here is the repair:\n```\n{"a":3}\n```\nHope it helps.',
      ),
    ).toEqual({ a: 3 });
    expect(
      parseJsonResponse<{ a: number }>('Sure. {"a":4} Done.'),
    ).toEqual({ a: 4 });
  });

  it('fails closed on malformed JSON', () => {
    expect(() => parseJsonResponse('not json at all {{{')).toThrow(
      /Cannot parse JSON/,
    );
    expect(() => parseJsonResponse('   ')).toThrow(/empty/);
  });
});

describe('repairWithCegis — multi-round counterexample guidance', () => {
  it('rejects a repair that fixes W_1 but breaks W_2, then verifies a repair guided by W_1 + W_2', async () => {
    const preset = getPreset('chinook-not-in-null');

    // Round 1: fixes the NULL three-valued-logic bug (W_1) but wrongly
    // *includes* rows whose BillingState is 'CA' — a brand-new divergence (W_2).
    const roundOneSql = `SELECT c.CustomerId, i.InvoiceId
FROM Customer c
JOIN Invoice i ON i.CustomerId = c.CustomerId
WHERE i.BillingState IS NULL
   OR i.BillingState = 'CA'
   OR i.BillingState NOT IN ('CA', 'NY')`;

    const mock = createMockClient([
      proposal('Guard the NULL case with IS NULL.', [
        { label: 'null-guard-v1', strategy: 'Add IS NULL guard', sql: roundOneSql },
      ]),
      proposal('Guard NULLs without changing which non-NULL states qualify.', [
        {
          label: 'null-guard-v2',
          strategy: 'IS NULL OR NOT IN, original state list preserved',
          sql: preset.repairedRewriteSql,
        },
      ]),
    ]);

    const events: CegisProgressEvent[] = [];
    const result = await repairWithCegis(
      {
        schemaDDL: preset.schemaDDL,
        originalSql: preset.originalSql,
        rewriteSql: preset.rewriteSql,
        maxUniverses: 40,
        seed: 1337,
      },
      { client: mock.client, onProgress: (event) => events.push(event) },
    );

    // Two Nexus rounds; the second prompt carries both accumulated witnesses.
    expect(mock.callCount).toBe(2);
    expect(result.rounds).toHaveLength(2);

    // Round 1: W_1 passed the quick replay, the full verifier caught W_2.
    const firstRound = result.rounds[0];
    expect(firstRound?.acceptedCandidateLabel).toBeNull();
    expect(firstRound?.newWitnessIndex).not.toBeNull();
    expect(firstRound?.candidates[0]?.safetyOk).toBe(true);
    expect(firstRound?.candidates[0]?.passedWitnesses).toBe(true);
    expect(firstRound?.candidates[0]?.verified).toBe(false);
    expect(firstRound?.candidates[0]?.verdict).toBe('DIVERGENT');

    // Round 2: receives Witness 1 AND Witness 2, returns the clean repair.
    const secondPrompt = userPrompt(mock.calls[1]);
    expect(secondPrompt).toContain('Witness 1');
    expect(secondPrompt).toContain('Witness 2');
    const secondRound = result.rounds[1];
    expect(secondRound?.acceptedCandidateLabel).toBe('null-guard-v2');
    expect(secondRound?.candidates[0]?.verified).toBe(true);

    // Real DuckDB verification of the accepted repair.
    expect(result.status).toBe('REPAIRED_AND_VERIFIED');
    expect(result.repairedSql).toBe(preset.repairedRewriteSql);
    expect(result.witnesses.length).toBeGreaterThanOrEqual(2);
    expect(result.finalReport?.verdict).toBe('EQUIVALENT_BOUNDED');
    expect(result.finalReport?.divergences).toBe(0);
    expect(result.finalReport?.universesRun).toBe(40);

    // Real measured telemetry aggregation across both calls.
    expect(result.nexus.totalCalls).toBe(2);
    expect(result.nexus.totalLatencyMs).toBe(500);
    expect(result.nexus.totalPromptTokens).toBe(1600);
    expect(result.nexus.totalCompletionTokens).toBe(800);
    expect(result.nexus.totalCostUsd).toBeCloseTo(0.002, 10);
    expect(result.nexus.modelsUsed).toEqual(['mock-nexus-model']);

    // Live progress events were emitted for the frontend.
    expect(
      events.some((event) => event.type === 'round_start' && event.round === 2),
    ).toBe(true);
    expect(
      events.some(
        (event) => event.type === 'nexus_response' && event.round === 1,
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) => event.type === 'round_complete' && event.accepted === true,
      ),
    ).toBe(true);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('returns ALREADY_EQUIVALENT with zero Nexus calls for an equivalent pair', async () => {
    const preset = getPreset('chinook-not-in-null');
    const mock = createMockClient([]);

    const result = await repairWithCegis(
      {
        schemaDDL: preset.schemaDDL,
        originalSql: preset.repairedOriginalSql,
        rewriteSql: preset.repairedRewriteSql,
        maxUniverses: 30,
      },
      { client: mock.client },
    );

    expect(result.status).toBe('ALREADY_EQUIVALENT');
    expect(mock.callCount).toBe(0);
    expect(result.nexus.totalCalls).toBe(0);
    expect(result.finalReport?.verdict).toBe('EQUIVALENT_BOUNDED');
  });
});

describe('repairWithCegis — fail closed', () => {
  it('fails closed when the model returns malformed JSON', async () => {
    const preset = getPreset('chinook-not-in-null');
    const mock = createMockClient([
      'Here is the repair, promise: {"rootCauseSummary": "unterminated',
    ]);

    const result = await repairWithCegis(
      {
        schemaDDL: preset.schemaDDL,
        originalSql: preset.originalSql,
        rewriteSql: preset.rewriteSql,
        maxUniverses: 30,
      },
      { client: mock.client },
    );

    expect(result.status).toBe('REPAIR_FAILED');
    expect(mock.callCount).toBe(1);
    expect(result.repairedSql).toBeNull();
    expect(result.finalReport).toBeNull();
    expect(result.errors.join(' ')).toMatch(/Cannot parse JSON/);
  });

  it('never executes unsafe SQL proposed by the model', async () => {
    const preset = getPreset('chinook-not-in-null');
    const mock = createMockClient([
      proposal('Drop the table instead.', [
        {
          label: 'destructive',
          strategy: 'DROP TABLE Invoice',
          sql: 'DROP TABLE Invoice; SELECT 1',
        },
      ]),
    ]);

    const result = await repairWithCegis(
      {
        schemaDDL: preset.schemaDDL,
        originalSql: preset.originalSql,
        rewriteSql: preset.rewriteSql,
        maxUniverses: 30,
      },
      { client: mock.client },
    );

    expect(result.status).toBe('REPAIR_FAILED');
    expect(mock.callCount).toBe(1);
    expect(result.repairedSql).toBeNull();
    const attempt = result.rounds[0]?.candidates[0];
    expect(attempt?.safetyOk).toBe(false);
    expect(attempt?.verified).toBe(false);
    expect(attempt?.report).toBeNull();
    expect(attempt?.safetyErrors.join(' ')).toMatch(/forbidden|SELECT|WITH/);
    expect(result.errors.join(' ')).toMatch(/fail-closed SQL safety validator/);
  });

  it('fails closed without any Nexus call when the original query is unsafe', async () => {
    const preset = getPreset('chinook-not-in-null');
    const mock = createMockClient([]);

    const result = await repairWithCegis(
      {
        schemaDDL: preset.schemaDDL,
        originalSql: 'DROP TABLE Customer',
        rewriteSql: preset.rewriteSql,
        maxUniverses: 30,
      },
      { client: mock.client },
    );

    expect(result.status).toBe('UNSUPPORTED');
    expect(mock.callCount).toBe(0);
    expect(result.errors.join(' ')).toMatch(/Original query/);
  });
});

describe('optimizeAndProve — catch and repair a buggy optimization', () => {
  it('rejects a fan-out rewrite, repairs it through CEGIS, and proves it with a benchmark', async () => {
    const preset = getPreset('chinook-optimize-slow');
    expect(existsSync(CHINOOK_SQLITE)).toBe(true);

    // A tempting but wrong "optimization": joining InvoiceLine straight onto
    // Customer multiplies SUM(Invoice.Total) once per line (join fan-out).
    const buggyFanout = `SELECT c.CustomerId, c.FirstName, c.LastName,
       SUM(i.Total) AS total_spent,
       COUNT(DISTINCT il.TrackId) AS track_count
FROM Customer c
LEFT JOIN Invoice i ON i.CustomerId = c.CustomerId
LEFT JOIN InvoiceLine il ON il.InvoiceId = i.InvoiceId
GROUP BY c.CustomerId, c.FirstName, c.LastName`;

    // Round 1 repair removes the fan-out but replaces LEFT JOINs with INNER
    // JOINs, silently dropping customers with no invoices (W_2).
    const buggyRepair = `WITH spend AS (
  SELECT CustomerId, SUM(Total) AS total_spent
  FROM Invoice
  GROUP BY CustomerId
), tracks AS (
  SELECT i.CustomerId, COUNT(DISTINCT il.TrackId) AS track_count
  FROM Invoice i
  JOIN InvoiceLine il ON il.InvoiceId = i.InvoiceId
  GROUP BY i.CustomerId
)
SELECT c.CustomerId, c.FirstName, c.LastName,
       s.total_spent,
       t.track_count
FROM Customer c
JOIN spend s ON s.CustomerId = c.CustomerId
JOIN tracks t ON t.CustomerId = c.CustomerId`;

    const mock = createMockClient([
      proposal('Replace correlated subqueries with grouped CTEs.', [
        {
          label: 'fanout-join',
          strategy: 'Join InvoiceLine directly and aggregate once',
          sql: buggyFanout,
        },
      ]),
      proposal('Pre-aggregate per customer before joining.', [
        {
          label: 'cte-inner-join',
          strategy: 'Grouped CTEs joined with INNER JOIN',
          sql: buggyRepair,
        },
      ]),
      proposal('Pre-aggregate and preserve empty groups with LEFT JOIN + COALESCE.', [
        {
          label: 'cte-left-join',
          strategy: 'Grouped CTEs joined with LEFT JOIN and COALESCE',
          sql: preset.rewriteSql,
        },
      ]),
    ]);

    const result = await optimizeAndProve(
      {
        schemaDDL: preset.schemaDDL,
        originalSql: preset.originalSql,
        sqlitePath: CHINOOK_SQLITE,
        maxUniverses: 40,
        seed: 1337,
      },
      { client: mock.client },
    );

    // Proposal + two repair rounds.
    expect(mock.callCount).toBe(3);
    expect(result.status).toBe('OPTIMIZED_AND_PROVEN');
    expect(result.best).not.toBeNull();

    const best = result.best;
    expect(best?.repaired).toBe(true);
    expect(best?.finalSql).toBe(preset.rewriteSql);
    expect(best?.finalReport?.verdict).toBe('EQUIVALENT_BOUNDED');
    expect(best?.finalReport?.divergences).toBe(0);
    expect(best?.finalReport?.universesRun).toBe(40);

    // Full CEGIS trace: the buggy fan-out was caught, a buggy repair was
    // caught too, and the third proposal was proven equivalent.
    expect(best?.cegis?.status).toBe('REPAIRED_AND_VERIFIED');
    expect(best?.cegis?.rounds).toHaveLength(2);
    expect(best?.cegis?.rounds[0]?.acceptedCandidateLabel).toBeNull();
    expect(best?.cegis?.rounds[1]?.acceptedCandidateLabel).toBe('cte-left-join');
    expect((best?.cegis?.witnesses.length ?? 0)).toBeGreaterThanOrEqual(2);

    // Real benchmark numbers measured against the real Chinook database.
    expect(result.benchmark).not.toBeNull();
    expect(result.benchmark?.origMs).toBeGreaterThan(0);
    expect(result.benchmark?.rewriteMs).toBeGreaterThan(0);
    expect(result.benchmark?.speedup).toBeGreaterThan(0);
    expect(result.benchmark?.runs).toBeGreaterThanOrEqual(1);

    // Telemetry from all three Nexus calls.
    expect(result.nexus.totalCalls).toBe(3);
    expect(result.nexus.modelsUsed).toEqual(['mock-nexus-model']);
  });
});
