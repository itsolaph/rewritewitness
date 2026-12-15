/**
 * Safe .env.local loader for Fireworks Nexus configuration.
 *
 * - Never overwrites variables that are already present in process.env.
 * - Walks up from the working directory (then from this module's directory)
 *   to find a `.env.local` file, so the CLI and server work from any cwd.
 * - Never logs or exposes secret values; only presence is ever reported.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface NexusEnvConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  providers: string;
}

const ENV_FILE_NAME = '.env.local';

const DEFAULT_BASE_URL = 'https://api.fireworks.ai/inference/v1';
const DEFAULT_MODEL = 'auto';
const DEFAULT_PROVIDERS = 'fireworks';

const SUPPORTED_KEYS = [
  'FIREWORKS_API_KEY',
  'FIREWORKS_BASE_URL',
  'FIREWORKS_MODEL',
  'NEXUS_PROVIDERS',
] as const;

type SupportedKey = (typeof SUPPORTED_KEYS)[number];

let loadAttempted = false;

function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    let value = line.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key.length > 0 && value.length > 0) values.set(key, value);
  }
  return values;
}

function walkUp(startDir: string): string | null {
  let dir = startDir;
  for (;;) {
    const candidate = join(dir, ENV_FILE_NAME);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function findEnvFile(): string | null {
  return walkUp(process.cwd()) ?? walkUp(dirname(fileURLToPath(import.meta.url)));
}

/**
 * Populate process.env from .env.local once, without ever overwriting
 * existing values. Safe to call repeatedly.
 */
export function ensureNexusEnvLoaded(): void {
  if (loadAttempted) return;
  loadAttempted = true;

  const allPresent = SUPPORTED_KEYS.every((key) => {
    const value = process.env[key];
    return typeof value === 'string' && value.length > 0;
  });
  if (allPresent) return;

  const file = findEnvFile();
  if (file === null) return;

  let values: Map<string, string>;
  try {
    values = parseEnvFile(readFileSync(file, 'utf8'));
  } catch {
    return;
  }

  for (const key of SUPPORTED_KEYS) {
    const current = process.env[key];
    if (typeof current === 'string' && current.length > 0) continue;
    const loaded = values.get(key);
    if (typeof loaded === 'string' && loaded.length > 0) {
      process.env[key] = loaded;
    }
  }
}

/** Resolved Fireworks Nexus configuration (never log `apiKey`). */
export function getNexusEnv(): NexusEnvConfig {
  ensureNexusEnvLoaded();
  return {
    apiKey: process.env['FIREWORKS_API_KEY'] ?? '',
    baseUrl: process.env['FIREWORKS_BASE_URL'] || DEFAULT_BASE_URL,
    model: process.env['FIREWORKS_MODEL'] || DEFAULT_MODEL,
    providers: process.env['NEXUS_PROVIDERS'] || DEFAULT_PROVIDERS,
  };
}

/** True when a Fireworks API key is available (presence only, never the value). */
export function isNexusConfigured(): boolean {
  return getNexusEnv().apiKey.length > 0;
}
