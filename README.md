# RewriteWitness

**Counterexample-guided SQL rewrite equivalence prover and repair engine — powered by in-process DuckDB and Fireworks Nexus (`Nexus Auto — Open weights only`).**

- **Live Demo (24/7):** https://rewritewitness.207-11-160-140.sslip.io *(DuckDB verification & witness replay are unlimited; live Fireworks Nexus repair/optimize endpoints are rate-limited to protect shared buildathon quota.)*
- **Source Repository:** https://github.com/itsolaph/rewritewitness

Developers and coding agents refactor and optimize SQL queries every day (`NOT EXISTS` → `NOT IN`, correlated subqueries → `JOIN`s, `LEFT JOIN` filter pushdown, `COUNT(*)` vs `COUNT(col)`). Broken rewrites routinely pass clean seed data in CI and silently corrupt revenue or analytics metrics in production.

**RewriteWitness** executes both queries in an isolated in-memory **DuckDB v2** engine across multi-strategy adversarial relational universes (empty tables, NULL three-valued logic, join fan-out duplication, duplicate bags, extracted literal boundaries, and seeded relational fuzzing) plus real public SQLite data (**Chinook**). When the queries diverge, a Zeller **`ddmin`** delta-minimizer shrinks the failing database down to a **1–4 row minimal counterexample** and exports a standalone `witness.sql` script you can paste into DuckDB, SQLite, or PostgreSQL to verify in seconds. Then a **Counterexample-Guided Inductive Synthesis (CEGIS)** loop calls **Fireworks Nexus** (`model: "auto"`, `x-nexus-providers: fireworks`) with the counterexample database and output diff, and re-tests every candidate repair in DuckDB until zero divergences remain.

---

## Architecture

```text
packages/
  core/   Deterministic DuckDB v2 oracle, fail-closed SQL safety validator,
          DDL & literal analyzer, 5-strategy adversarial universe fuzzer,
          Zeller ddmin delta-minimizer, witness.sql renderer, 7 curated presets
  nexus/  Fireworks Nexus OpenAI-compatible client (model: "auto", open weights only),
          real measured telemetry (routed model, ms, tok/s, USD), CEGIS repair loop,
          and Optimize & Prove driver
  cli/    Terminal interface (`rw presets | verify | repair | optimize`) with CI exit codes
apps/
  web/    Express 5 REST + SSE API server and React + Vite workbench
fixtures/
  Chinook_Sqlite.sqlite   Real public Chinook database (59 customers, 412 invoices,
                          202 NULL BillingState rows, 2,240 invoice lines, 3,503 tracks)
```

### Bounded Equivalence & Fail-Closed Guarantees

RewriteWitness is an honest **bounded-equivalence prover**, not a universal theorem prover:

- **Zero LLM-as-a-judge:** Fireworks Nexus proposes candidate SQL repairs and optimizations, but every candidate is verified strictly by real DuckDB execution against all accumulated counterexample witnesses `W_1..W_k`, 200+ adversarial universes, and (when attached) the real Chinook SQLite database.
- **Fail-closed safety:** Only single read-only `SELECT` or `WITH ... SELECT` statements are accepted. DDL, DML, multi-statement injection, `ATTACH`, `COPY`, `PRAGMA`, filesystem/network readers (`read_csv`, `httpfs`, replacement scans), and dollar-quoted strings are rejected before execution. Nondeterministic functions (`RANDOM()`, `CURRENT_TIMESTAMP`) are explicitly flagged.
- **Independent falsification:** Every divergence exports a standalone `witness.sql` script and supports one-click replay in a brand-new isolated DuckDB instance (`POST /api/replay-witness`).

---

## Quickstart (Reproduce from Fresh Clone)

### Prerequisites

- **Node.js 22+** (tested on Node 26.8.1)
- **Fireworks Nexus API key** (only required for live CEGIS `repair` and `optimize`; all deterministic `verify`, `replay`, and unit tests run 100% locally with zero API calls)

### 1. Install, Build, and Test

```bash
git clone https://github.com/itsolaph/rewritewitness.git
cd rewritewitness
npm install
npm run build
npm run typecheck
npm test
```

Expected result: **63/63 tests passing** (55 core DuckDB oracle/fuzzer/minimizer/Chinook tests + 8 CEGIS & fail-closed tests).

### 2. Configure Fireworks Nexus (Open-Weight Only)

Create `.env.local` in the repository root (gitignored — never commit secrets):

```bash
FIREWORKS_API_KEY=fw_your_key_here
FIREWORKS_BASE_URL=https://api.fireworks.ai/inference/v1
FIREWORKS_MODEL=auto
NEXUS_PROVIDERS=fireworks
```

> **Model settings:** RewriteWitness sends `model: "auto"` with header `x-nexus-providers: fireworks`, restricting routing strictly to Fireworks-hosted open-weight models (`deepseek-v4p1-flash-1017-ultrafast`, `glm-5p3`, etc.).

### 3. Run the CLI

```bash
# List all 7 curated SQL traps and Optimize & Prove benchmark cases
npm run --silent rw -- presets

# Verify a broken SQL rewrite locally with DuckDB (exits 1 + prints 2-row witness)
npm run --silent rw -- verify --preset chinook-not-in-null --emit-witness witness.sql

# Run live Fireworks Nexus CEGIS repair loop (exits 0 when verified equivalent)
npm run --silent rw -- repair --preset chinook-not-in-null

# Run live Optimize & Prove on the real Chinook database
npm run --silent rw -- optimize --preset chinook-optimize-slow

# Verify your own schema + SQL files (CI exit codes: 0=equivalent, 1=divergent, 2=error/unsafe)
npm run --silent rw -- verify --schema schema.sql --orig original.sql --rewrite candidate.sql
```

### 4. Run the Web Workbench

```bash
# Production build served by Express on http://localhost:3080
npm run build
PORT=3080 npm run start --workspace=@rewritewitness/web
```

Or run Vite + Express with hot reload during development:

```bash
npm run dev
```

Open `http://localhost:3080`. The workbench automatically verifies `chinook-not-in-null` on load, displays the minimized 2-row counterexample database (plus the real Chinook 384-vs-182 row divergence), lets you replay the witness in a fresh DuckDB instance, run live SSE **Repair with Fireworks Nexus**, apply the verified SQL, or switch to **Optimize and prove** / **Custom SQL**.

---

## How Fireworks Nexus Was Used

- **Track & Model Option:** Indie Track (solo) · Coding Agent: **Claude Code** (`nexus claude`) · Model Option: **Nexus Auto — Open weights only** (`nexus auto --providers fireworks`).
- **Build-time engineering:** `@rewritewitness/core`, `@rewritewitness/nexus`, `@rewritewitness/cli`, and `apps/web` were built using Claude Code routed through Fireworks Nexus Auto (open weights only), dynamically routing turns across `deepseek-v4p1-flash-1017-ultrafast` and `glm-5p3`.
- **Runtime CEGIS loop:** Every live repair and optimization call in `@rewritewitness/nexus` routes through `https://api.fireworks.ai/inference/v1/chat/completions` with `model: "auto"` and `x-nexus-providers: fireworks`. High-throughput open-weight generation makes multi-candidate counterexample-guided repair interactive inside a 3–6 second human workflow rather than an offline batch job.

---

---

## Eval & Hill-Climb Benchmark (DuckDB Oracle, Held-Out Test Split)

To verify CEGIS repair quality, cost, and latency under realistic SQL traps without relying on an LLM judge, we built a deterministic 38-case suite (`evals/cegis-repair/cases.json`): 36 divergent pairs across 6 SQL failure families (`null_3vl`, `outer_join_empty`, `join_fanout`, `aggregate_null_having`, `bag_set_window`, `compound_multi_bug`) plus 2 already-equivalent negative guards (`equiv_guard`, expecting zero LLM calls). Cases are split randomly 50/50 stratified by family (`19 train / 19 test`, `2 reps` = 76 live runs/variant) and graded by an **independent DuckDB verification seed** (`seed=99991`, 250 universes, separate from CEGIS's internal seed `1337`).

| Variant | Change | Held-Out Test `any_verified` | Held-Out Test `latency_s` | Held-Out Test `out_tokens` | Held-Out Test `cost_usd` / case | Total 76-Run Spend |
|---|---|---:|---:|---:|---:|---:|
| `baseline` (`5ac4a40`) | Initial prompt + validator | 100.0% | 2.60 s | 692 | $0.00148 | $0.1059 |
| `v1` (`[REQUIRED]`) | Allow SQL `IS [NOT] DISTINCT FROM 'lit'` in `safety.ts` | 100.0% | 2.56 s | 749 | $0.00142 | $0.1020 |
| `v2` *(reverted)* | `reasoning_effort='none'` in `client.ts` | 97.4% *(all)* | 2.05 s | 264 | $0.00080 | $0.0569 |
| **`v3` (shipped)** | **`v1` + Round-1 single-candidate prompt & tighter JSON in `cegis.ts`** | **100.0% (76/76)** | **1.89 s (-27.2%, sig)** | **296 (-57.3%, sig)** | **$0.00084 (-43.3%, sig)** | **$0.0599** |

Key takeaways from the held-out paired 95% CI evaluation (307 live Nexus Auto runs, 0 infra errors):

- **Real validator bug caught & fixed (`v1`):** `BARE_TABLE_SOURCE_RE` in `packages/core/src/safety.ts` previously flagged valid SQL `IS [NOT] DISTINCT FROM 'literal'` as a DuckDB file replacement scan. Fixing it eliminated all false-positive rejections while keeping file-path scans blocked.
- **Why thinking stays on (`v2` reverted):** Disabling reasoning (`reasoning_effort='none'`) broke compound multi-bug fan-out repairs (`cmp_01_fanout_outer_coalesce` failed independent DuckDB verification on both reps). Asking for 1 focused repair candidate on Round 1 instead of 2–3 (`v3`, escalating to 2 on Round 2+ if a new witness appears) cut hidden reasoning tokens by **-54.2%** (`434 -> 199`) and total output tokens by **-57.3%** while preserving **100.0% (76/76)** DuckDB-verified equivalence and `0` Round-2 retries.
- **Distinct-SQL trade-off:** Under the stricter `strict_repair` metric (which also requires textual difference from `originalSql`), `v3` scored `92.1%` on held-out test; 100% of the 8/76 non-strict rows passed independent DuckDB verification cleanly and simply returned the canonical single-clause SQL matching `originalSql` (e.g., `COUNT(o.id)` or `EXISTS`).

Reproduce locally:

```bash
node evals/cegis-repair/run_eval.mjs --flow evals/cegis-repair --approve-harness
node evals/cegis-repair/run_eval.mjs --flow evals/cegis-repair --variant v3 --reps 2 --concurrency 5
node evals/cegis-repair/analyze_summary.mjs evals/cegis-repair
```

## License & Third-Party Credits

Licensed under the [MIT License](LICENSE). See [THIRD_PARTY.md](THIRD_PARTY.md) for DuckDB, Chinook Database, Fireworks Nexus, and frontend font/library attributions.
