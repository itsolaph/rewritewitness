/**
 * @rewritewitness/nexus — Fireworks Nexus integration for RewriteWitness.
 *
 * - Safe .env.local loading (env.ts)
 * - Fireworks Nexus client with measured telemetry and fail-closed JSON parsing (client.ts)
 * - Standalone witness replay in isolated DuckDB (witness.ts)
 * - CEGIS repair engine and Optimize & Prove driver (cegis.ts)
 */

export * from './env.js';
export * from './client.js';
export * from './witness.js';
export * from './cegis.js';

/**
 * Alias for the core fail-closed read-only SQL validator, under the name the
 * CEGIS workflow uses: every LLM-proposed query must pass `validateSqlQuery`
 * (i.e. `validateReadOnlySql` from @rewritewitness/core) before execution.
 */
export { validateReadOnlySql as validateSqlQuery } from '@rewritewitness/core';
