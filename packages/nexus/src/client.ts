/**
 * Fireworks Nexus client (OpenAI-compatible chat completions).
 *
 * Uses native fetch, retries once on transient 429/5xx responses or network
 * failures, enforces a 45s timeout via AbortController, and reports measured
 * telemetry (never estimated): model routed by Nexus, latency, tokens, cost,
 * and throughput. The API key is only ever sent in the Authorization header.
 */

import { performance } from 'node:perf_hooks';
import { getNexusEnv } from './env.js';

export interface NexusChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Measured telemetry for exactly one Nexus call. */
export interface NexusCallTelemetry {
  /** The model Nexus actually routed to (e.g. "deepseek-v4p1-flash-1017-ultrafast"). */
  model: string;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  /** completionTokens / (latencyMs / 1000). */
  tokensPerSecond: number;
  costUsd: number;
}

export interface NexusChatResult {
  text: string;
  telemetry: NexusCallTelemetry;
}

export interface NexusChatOptions {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

/** The surface CEGIS depends on; mocked in tests. */
export interface NexusClient {
  chat(
    messages: NexusChatMessage[],
    options?: NexusChatOptions,
  ): Promise<NexusChatResult>;
}

export interface FireworksNexusClientConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  providers?: string;
  timeoutMs?: number;
}

export const NEXUS_REQUEST_TIMEOUT_MS = 45_000;

const DEFAULT_TEMPERATURE = 0.1;
const DEFAULT_MAX_TOKENS = 2048;
const REQUEST_TITLE = 'RewriteWitness';
const RETRY_DELAY_MS = 600;

interface FireworksUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number };
}

interface FireworksChatCompletion {
  model?: string;
  choices?: { message?: { content?: string | null } }[];
  usage?: FireworksUsage;
}

class TransientNexusError extends Error {}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** Collect every balanced top-level JSON object/array found in `source`. */
function extractBalancedJson(source: string): string[] {
  const results: string[] = [];
  for (let start = 0; start < source.length; start += 1) {
    const first = source[start];
    if (first !== '{' && first !== '[') continue;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;

    for (let index = start; index < source.length; index += 1) {
      const ch = source[index];
      if (ch === undefined) break;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth === 0) {
          end = index;
          break;
        }
      }
    }

    if (end !== -1) {
      results.push(source.slice(start, end + 1));
      start = end;
    }
  }
  return results;
}

/**
 * Parse JSON out of a model response that may be raw JSON, fenced in markdown
 * code blocks, or wrapped in prose. Fails closed with a clear error rather than
 * returning a partially parsed value.
 */
export function parseJsonResponse<T>(text: string): T {
  const trimmed = (text ?? '').trim();
  if (trimmed.length === 0) {
    throw new Error('Cannot parse Nexus JSON response: the response is empty.');
  }

  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(trimmed);
  const sources: string[] = [];
  const fencedBody = fenced?.[1];
  if (typeof fencedBody === 'string' && fencedBody.trim().length > 0) {
    sources.push(fencedBody.trim());
  }
  sources.push(trimmed);

  for (const source of sources) {
    for (const candidate of extractBalancedJson(source)) {
      try {
        return JSON.parse(candidate) as T;
      } catch {
        // Try the next balanced candidate.
      }
    }
    try {
      return JSON.parse(source) as T;
    } catch {
      // Fall through to the next source.
    }
  }

  throw new Error(
    `Cannot parse JSON from the Nexus response. Snippet: ${JSON.stringify(truncate(trimmed, 240))}`,
  );
}

/**
 * Fireworks Nexus client. Construct with no arguments to read configuration
 * from the environment / .env.local.
 */
export class FireworksNexusClient implements NexusClient {
  private readonly config: Required<FireworksNexusClientConfig>;

  constructor(config: FireworksNexusClientConfig = {}) {
    const env = getNexusEnv();
    this.config = {
      apiKey: config.apiKey ?? env.apiKey,
      baseUrl: config.baseUrl ?? env.baseUrl,
      model: config.model ?? env.model,
      providers: config.providers ?? env.providers,
      timeoutMs: config.timeoutMs ?? NEXUS_REQUEST_TIMEOUT_MS,
    };
  }

  async chat(
    messages: NexusChatMessage[],
    options: NexusChatOptions = {},
  ): Promise<NexusChatResult> {
    if (this.config.apiKey.length === 0) {
      throw new Error(
        'Fireworks Nexus is not configured: FIREWORKS_API_KEY is missing from process.env and .env.local.',
      );
    }

    const temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;

    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const body = JSON.stringify({
      model: this.config.model || 'auto',
      messages,
      temperature,
      max_tokens: maxTokens,
    });

    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        return await this.request(url, body, timeoutMs);
      } catch (error) {
        lastError = error;
        if (!(error instanceof TransientNexusError) || attempt === 2) {
          if (error instanceof TransientNexusError) {
            throw new Error(`${error.message} (gave up after ${attempt} attempt(s))`);
          }
          throw error;
        }
        await delay(RETRY_DELAY_MS);
      }
    }

    throw new Error(
      `Fireworks Nexus request failed: ${errorMessage(lastError ?? 'unknown error')}`,
    );
  }

  private async request(
    url: string,
    body: string,
    timeoutMs: number,
  ): Promise<NexusChatResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = performance.now();

    try {
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.config.apiKey}`,
            'Content-Type': 'application/json',
            'x-nexus-providers': this.config.providers || 'fireworks',
            'X-Title': REQUEST_TITLE,
          },
          body,
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) {
          throw new Error(
            `Fireworks Nexus request timed out after ${timeoutMs}ms.`,
          );
        }
        throw new TransientNexusError(
          `Fireworks Nexus request failed before a response was received: ${errorMessage(error)}`,
        );
      }

      const latencyMs = performance.now() - startedAt;

      if (!response.ok) {
        const detail = await response
          .text()
          .then((text) => truncate(text, 300))
          .catch(() => '');
        const message = `Fireworks Nexus HTTP ${response.status}${
          detail.length > 0 ? `: ${detail}` : ''
        }`;
        if (response.status === 429 || response.status >= 500) {
          throw new TransientNexusError(message);
        }
        throw new Error(message);
      }

      let answer: FireworksChatCompletion;
      try {
        answer = (await response.json()) as FireworksChatCompletion;
      } catch (error) {
        throw new Error(
          `Fireworks Nexus returned a response that is not valid JSON: ${errorMessage(error)}`,
        );
      }

      const content = answer.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim().length === 0) {
        throw new Error('Fireworks Nexus returned no message content.');
      }

      const usage = answer.usage;
      const completionTokens = toNumber(usage?.completion_tokens);
      const promptTokens = toNumber(usage?.prompt_tokens);
      const telemetry: NexusCallTelemetry = {
        model:
          typeof answer.model === 'string' && answer.model.length > 0
            ? answer.model
            : this.config.model || 'auto',
        latencyMs,
        promptTokens,
        completionTokens,
        reasoningTokens: toNumber(usage?.completion_tokens_details?.reasoning_tokens),
        cachedTokens: toNumber(usage?.prompt_tokens_details?.cached_tokens),
        tokensPerSecond:
          latencyMs > 0 && completionTokens > 0
            ? completionTokens / (latencyMs / 1000)
            : 0,
        costUsd: toNumber(usage?.cost),
      };

      return { text: content, telemetry };
    } finally {
      clearTimeout(timer);
    }
  }
}
