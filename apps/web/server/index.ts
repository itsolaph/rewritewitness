/**
 * RewriteWitness web server (Express 5).
 *
 * REST + SSE API over the core verifier and the live Fireworks Nexus CEGIS
 * engine. The API key is never exposed by any endpoint; only its presence is
 * reported.
 */

import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import {
  PRESETS,
  escapeSqlString,
  formatSqlIdentifier,
  parseSchemaDDL,
  verifySqlEquivalence,
  type TableRow,
  type WitnessDatabase,
} from '@rewritewitness/core';
import {
  getNexusEnv,
  isNexusConfigured,
  optimizeAndProve,
  replayWitness,
  repairWithCegis,
  type CegisProgressEvent,
  type CegisRepairResult,
  type OptimizeProveResult,
} from '@rewritewitness/nexus';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DEFAULT_PORT = 3080;
const BODY_LIMIT = '1mb';

function findRepoRoot(start: string): string {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, 'fixtures', 'Chinook_Sqlite.sqlite'))) return dir;
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'packages'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return dir;
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot(__dirname);
const CHINOOK_SQLITE = join(REPO_ROOT, 'fixtures', 'Chinook_Sqlite.sqlite');
const DIST_DIR = join(__dirname, '..', 'dist');

// ---------------------------------------------------------------------------
// Startup facts (computed once, never secret)
// ---------------------------------------------------------------------------

let duckdbReady = false;

function checkDuckDB(): void {
  DuckDBInstance.create(':memory:')
    .then((instance) => {
      instance.closeSync();
      duckdbReady = true;
    })
    .catch(() => {
      duckdbReady = false;
    });
}
checkDuckDB();

interface ChinookTableStats {
  rows: number;
  nulls: Record<string, number>;
}

type ChinookStats = Record<string, ChinookTableStats>;

async function computeChinookStats(path: string): Promise<ChinookStats | null> {
  if (!existsSync(path)) return null;
  const instance = await DuckDBInstance.create(':memory:');
  try {
    const conn = await instance.connect();
    await conn.run(`ATTACH ${escapeSqlString(path)} AS chinook (READ_ONLY)`);

    // Union of the tables the presets reference, keyed to their columns.
    const tables = new Map<string, Set<string>>();
    for (const preset of PRESETS) {
      for (const table of parseSchemaDDL(preset.schemaDDL)) {
        const columns = tables.get(table.name) ?? new Set<string>();
        for (const column of table.columns) columns.add(column.name);
        tables.set(table.name, columns);
      }
    }

    const stats: ChinookStats = {};
    for (const [tableName, columns] of tables) {
      try {
        const rowCount = await countRows(conn, tableName, '*');
        const nulls: Record<string, number> = {};
        for (const column of columns) {
          const nonNull = await countRows(conn, tableName, column);
          nulls[column] = Math.max(0, rowCount - nonNull);
        }
        stats[tableName] = { rows: rowCount, nulls };
      } catch {
        // Table is not part of the real Chinook database (synthetic presets).
      }
    }
    return stats;
  } catch {
    return null;
  } finally {
    try {
      instance.closeSync();
    } catch {
      // ignore
    }
  }
}

async function countRows(
  conn: DuckDBConnection,
  tableName: string,
  column: string,
): Promise<number> {
  const expression =
    column === '*' ? 'COUNT(*)' : `COUNT(${formatSqlIdentifier(column)})`;
  const reader = await conn.runAndReadAll(
    `SELECT ${expression} FROM chinook.${formatSqlIdentifier(tableName)}`,
  );
  return Number(reader.getRows()[0]?.[0] ?? 0);
}

const chinookStatsPromise = computeChinookStats(CHINOOK_SQLITE);

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

class ValidationError extends Error {
  readonly status = 400;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('Request body must be a JSON object.');
  }
  return value as Record<string, unknown>;
}

function requireSql(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(`Field "${field}" must be a non-empty string.`);
  }
  if (value.length > 100_000) {
    throw new ValidationError(`Field "${field}" exceeds the 100kB limit.`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ValidationError(`Field "${field}" must be a number.`);
  }
  return value;
}

function resolveSqlitePath(body: Record<string, unknown>): string | undefined {
  if (body['useRealChinook'] === true) return CHINOOK_SQLITE;
  const raw = body['sqlitePath'];
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const fixturesRoot = resolve(REPO_ROOT, 'fixtures');
  const resolved = resolve(isAbsolute(raw) ? raw : join(REPO_ROOT, raw));
  if (!resolved.startsWith(fixturesRoot + '/') && resolved !== CHINOOK_SQLITE) {
    throw new ValidationError('sqlitePath must resolve inside the bundled fixtures/ directory.');
  }
  if (!existsSync(resolved)) {
    throw new ValidationError(`sqlitePath does not exist: ${resolved}`);
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// SSE helpers
// ---------------------------------------------------------------------------

function initSse(res: Response): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
}

function sendSse(res: Response, event: CegisProgressEvent): void {
  if (res.writableEnded) return;
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: BODY_LIMIT }));

// ---------------------------------------------------------------------------
// Sliding-window rate limiter for live AI endpoints (DuckDB stays unlimited)
// ---------------------------------------------------------------------------

const AI_LIMIT_PER_IP = Math.max(
  1,
  Number(process.env['AI_RATE_LIMIT_PER_IP_HOUR'] ?? 15),
);
const AI_LIMIT_GLOBAL = Math.max(
  1,
  Number(process.env['AI_RATE_LIMIT_GLOBAL_HOUR'] ?? 60),
);
const AI_WINDOW_MS = 60 * 60 * 1000;
const aiHitsByIp = new Map<string, number[]>();
let aiGlobalHits: number[] = [];

function checkAiRateLimit(req: Request): { ok: true } | { ok: false; message: string } {
  const now = Date.now();
  const cutoff = now - AI_WINDOW_MS;
  aiGlobalHits = aiGlobalHits.filter((t) => t > cutoff);
  if (aiGlobalHits.length >= AI_LIMIT_GLOBAL) {
    return {
      ok: false,
      message:
        'Hourly shared demo quota reached for live Fireworks Nexus repair. Deterministic DuckDB verification and witness replay remain unlimited.',
    };
  }
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const prev = (aiHitsByIp.get(ip) ?? []).filter((t) => t > cutoff);
  if (prev.length >= AI_LIMIT_PER_IP) {
    aiHitsByIp.set(ip, prev);
    return {
      ok: false,
      message: `Rate limit reached (${AI_LIMIT_PER_IP} live Fireworks Nexus runs/hour per IP). Deterministic DuckDB verification remains unlimited.`,
    };
  }
  prev.push(now);
  aiHitsByIp.set(ip, prev);
  aiGlobalHits.push(now);
  return { ok: true };
}

app.get('/api/health', (_req, res) => {
  const env = getNexusEnv();
  res.json({
    ok: true,
    duckdbReady,
    chinookAvailable: existsSync(CHINOOK_SQLITE),
    nexusConfigured: isNexusConfigured(),
    model: env.model,
    providers: env.providers,
  });
});

app.get('/api/presets', async (_req, res) => {
  res.json({
    presets: PRESETS,
    chinook: await chinookStatsPromise,
  });
});

app.post('/api/verify', async (req, res) => {
  const body = asRecord(req.body);
  const report = await verifySqlEquivalence({
    schemaDDL: requireSql(body['schemaDDL'], 'schemaDDL'),
    originalSql: requireSql(body['originalSql'], 'originalSql'),
    rewriteSql: requireSql(body['rewriteSql'], 'rewriteSql'),
    sqlitePath: resolveSqlitePath(body),
    maxUniverses: optionalNumber(body['maxUniverses'], 'maxUniverses'),
    seed: optionalNumber(body['seed'], 'seed'),
    mode: 'verify',
  });
  res.json({ report });
});

interface RepairRequestBody {
  schemaDDL: string;
  originalSql: string;
  rewriteSql: string;
  sqlitePath?: string;
  maxUniverses?: number;
  seed?: number;
  maxRounds?: number;
}

function parseRepairBody(raw: unknown): RepairRequestBody {
  const body = asRecord(raw);
  return {
    schemaDDL: requireSql(body['schemaDDL'], 'schemaDDL'),
    originalSql: requireSql(body['originalSql'], 'originalSql'),
    rewriteSql: requireSql(body['rewriteSql'], 'rewriteSql'),
    sqlitePath: resolveSqlitePath(body),
    maxUniverses: optionalNumber(body['maxUniverses'], 'maxUniverses'),
    seed: optionalNumber(body['seed'], 'seed'),
    maxRounds: optionalNumber(body['maxRounds'], 'maxRounds'),
  };
}

app.post('/api/repair', async (req, res) => {
  const limit = checkAiRateLimit(req);
  if (!limit.ok) {
    res.status(429).json({ error: limit.message });
    return;
  }
  const body = parseRepairBody(req.body);
  const result: CegisRepairResult = await repairWithCegis(body);
  res.json({ result });
});

app.post('/api/repair/stream', (req, res) => {
  const limit = checkAiRateLimit(req);
  if (!limit.ok) {
    res.status(429).json({ error: limit.message });
    return;
  }
  let body: RepairRequestBody;
  try {
    body = parseRepairBody(req.body);
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
    return;
  }

  initSse(res);

  // The engine itself emits a terminal "done" event carrying the full result.
  repairWithCegis(body, { onProgress: (event) => sendSse(res, event) })
    .then(() => {
      res.end();
    })
    .catch((error: unknown) => {
      sendSse(res, {
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
      res.end();
    });

  req.on('close', () => {
    // Client disconnected; nothing to clean up (work runs to completion).
  });
});

interface OptimizeRequestBody {
  schemaDDL: string;
  originalSql: string;
  sqlitePath?: string;
  maxUniverses?: number;
  seed?: number;
  maxRounds?: number;
}

function parseOptimizeBody(raw: unknown): OptimizeRequestBody {
  const body = asRecord(raw);
  return {
    schemaDDL: requireSql(body['schemaDDL'], 'schemaDDL'),
    originalSql: requireSql(body['originalSql'], 'originalSql'),
    sqlitePath: resolveSqlitePath(body),
    maxUniverses: optionalNumber(body['maxUniverses'], 'maxUniverses'),
    seed: optionalNumber(body['seed'], 'seed'),
    maxRounds: optionalNumber(body['maxRounds'], 'maxRounds'),
  };
}

app.post('/api/optimize', async (req, res) => {
  const limit = checkAiRateLimit(req);
  if (!limit.ok) {
    res.status(429).json({ error: limit.message });
    return;
  }
  const body = parseOptimizeBody(req.body);
  const result: OptimizeProveResult = await optimizeAndProve(body);
  res.json({ result });
});

app.post('/api/optimize/stream', (req, res) => {
  const limit = checkAiRateLimit(req);
  if (!limit.ok) {
    res.status(429).json({ error: limit.message });
    return;
  }
  let body: OptimizeRequestBody;
  try {
    body = parseOptimizeBody(req.body);
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
    return;
  }

  initSse(res);

  // The engine itself emits a terminal "done" event carrying the full result.
  optimizeAndProve(body, { onProgress: (event) => sendSse(res, event) })
    .then(() => {
      res.end();
    })
    .catch((error: unknown) => {
      sendSse(res, {
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
      res.end();
    });
});

app.post('/api/replay-witness', async (req, res) => {
  const body = asRecord(req.body);

  const witnessRaw = body['witness'];
  if (
    witnessRaw === null ||
    typeof witnessRaw !== 'object' ||
    Array.isArray(witnessRaw)
  ) {
    throw new ValidationError('Field "witness" must be an object.');
  }
  const tablesRaw = (witnessRaw as Record<string, unknown>)['tables'];
  if (tablesRaw === null || typeof tablesRaw !== 'object' || Array.isArray(tablesRaw)) {
    throw new ValidationError('Field "witness.tables" must be an object.');
  }

  const tables: Record<string, TableRow[]> = {};
  for (const [tableName, rows] of Object.entries(
    tablesRaw as Record<string, unknown>,
  )) {
    if (!Array.isArray(rows)) {
      throw new ValidationError(`witness.tables.${tableName} must be an array of rows.`);
    }
    tables[tableName] = rows as TableRow[];
  }

  const report = await replayWitness({
    schemaDDL: requireSql(body['schemaDDL'], 'schemaDDL'),
    witness: { tables } satisfies WitnessDatabase,
    originalSql: requireSql(body['originalSql'], 'originalSql'),
    rewriteSql: requireSql(body['rewriteSql'], 'rewriteSql'),
    orderSensitive:
      body['orderSensitive'] === undefined || body['orderSensitive'] === null
        ? undefined
        : body['orderSensitive'] === true,
  });

  res.json({ report });
});

// Unknown API route: 404 JSON (never falls through to the SPA).
app.use('/api', (req, res) => {
  res.status(404).json({ error: `Unknown API route: ${req.method} ${req.path}` });
});

// Static frontend + SPA fallback for non-API GET routes.
if (existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR));
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET') {
      next();
      return;
    }
    const index = join(DIST_DIR, 'index.html');
    if (existsSync(index)) {
      res.sendFile(index);
      return;
    }
    next();
  });
}

// Safe error handler: no stack traces, no internals, no secrets.
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const status =
    error instanceof ValidationError || (error as { status?: number })?.status === 400
      ? 400
      : 500;
  const message = error instanceof Error ? error.message : String(error);
  if (status === 500) {
    console.error('[rewritewitness] request failed:', message);
  }
  res.status(status).json({ error: message });
});

const port = Number(process.env['PORT'] ?? DEFAULT_PORT);
app.listen(port, () => {
  console.log(`RewriteWitness API listening on http://localhost:${port}`);
  console.log(
    `Chinook dataset: ${existsSync(CHINOOK_SQLITE) ? CHINOOK_SQLITE : 'not found'} | ` +
      `Fireworks Nexus: ${isNexusConfigured() ? 'configured' : 'NOT configured'}`,
  );
});
