/**
 * Typed client for the RewriteWitness REST + SSE API.
 *
 * Every value rendered by the workbench comes from one of these responses or
 * from a streamed CEGIS event. Nothing here invents metrics.
 */

import type {
  PresetCase,
  VerificationReport,
  WitnessDatabase,
} from '@rewritewitness/core';
import type {
  CegisProgressEvent,
  NexusCallTelemetry,
  WitnessReplayReport,
} from '@rewritewitness/nexus';

export interface HealthResponse {
  ok: boolean;
  duckdbReady: boolean;
  chinookAvailable: boolean;
  nexusConfigured: boolean;
  model: string;
  providers: string;
}

export interface ChinookTableStats {
  rows: number;
  nulls: Record<string, number>;
}

export type ChinookStats = Record<string, ChinookTableStats>;

export interface PresetsResponse {
  presets: PresetCase[];
  chinook: ChinookStats | null;
}

export interface VerifyPayload {
  schemaDDL: string;
  originalSql: string;
  rewriteSql: string;
  useRealChinook?: boolean;
  maxUniverses?: number;
  seed?: number;
}

export interface RepairPayload {
  schemaDDL: string;
  originalSql: string;
  rewriteSql: string;
  useRealChinook?: boolean;
  maxUniverses?: number;
  seed?: number;
  maxRounds?: number;
}

export interface OptimizePayload {
  schemaDDL: string;
  originalSql: string;
  useRealChinook?: boolean;
  maxUniverses?: number;
  seed?: number;
  maxRounds?: number;
}

export interface ReplayWitnessPayload {
  schemaDDL: string;
  witness: WitnessDatabase;
  originalSql: string;
  rewriteSql: string;
  orderSensitive?: boolean;
}

export interface VerifyResponse {
  report: VerificationReport;
}

export interface ReplayWitnessResponse {
  report: WitnessReplayReport;
}

export type { CegisProgressEvent, NexusCallTelemetry, WitnessReplayReport };

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as unknown;
    if (
      body !== null &&
      typeof body === 'object' &&
      typeof (body as Record<string, unknown>)['error'] === 'string'
    ) {
      return (body as Record<string, string>)['error'] as string;
    }
  } catch {
    // Fall through to the status-based message.
  }
  return `Request failed with HTTP ${response.status}.`;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    throw new Error(
      `Could not reach the RewriteWitness API: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  try {
    return (await response.json()) as T;
  } catch (error) {
    throw new Error(
      `The API returned a response that is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function fetchHealth(): Promise<HealthResponse> {
  return requestJson<HealthResponse>('/api/health');
}

export function fetchPresets(): Promise<PresetsResponse> {
  return requestJson<PresetsResponse>('/api/presets');
}

export function runVerify(payload: VerifyPayload): Promise<VerifyResponse> {
  return requestJson<VerifyResponse>('/api/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function runReplayWitness(
  payload: ReplayWitnessPayload,
): Promise<ReplayWitnessResponse> {
  return requestJson<ReplayWitnessResponse>('/api/replay-witness', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/**
 * Consume an SSE response body, emitting one parsed `CegisProgressEvent` per
 * `data:` block. Multi-line data fields are joined with newlines as the SSE
 * specification requires.
 */
async function streamSse(
  url: string,
  payload: unknown,
  onEvent: (event: CegisProgressEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (error) {
    if (signal?.aborted === true) return;
    throw new Error(
      `Could not reach the RewriteWitness API: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (!response.ok) {
    throw new Error(await readError(response));
  }
  if (response.body === null) {
    throw new Error('The API opened an event stream without a readable body.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatch = (block: string): void => {
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (dataLines.length === 0) return;
    const data = dataLines.join('\n').trim();
    if (data.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      // Ignore malformed keepalive frames rather than killing the stream.
      return;
    }
    if (parsed !== null && typeof parsed === 'object') {
      onEvent(parsed as CegisProgressEvent);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer = (buffer + decoder.decode(value, { stream: true })).replace(
      /\r\n/g,
      '\n',
    );
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      dispatch(block);
      boundary = buffer.indexOf('\n\n');
    }
  }

  buffer = (buffer + decoder.decode()).replace(/\r\n/g, '\n');
  if (buffer.trim().length > 0) dispatch(buffer);
}

export function streamRepair(
  payload: RepairPayload,
  onEvent: (event: CegisProgressEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  return streamSse('/api/repair/stream', payload, onEvent, signal);
}

export function streamOptimize(
  payload: OptimizePayload,
  onEvent: (event: CegisProgressEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  return streamSse('/api/optimize/stream', payload, onEvent, signal);
}
