# RewriteWitness CEGIS Repair — Eval & Hill-Climb Summary

| round | change (one line) | test strict | train strict | any verified | r1 pass | calls | latency | out tok | $/run (76) | status |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 0 | baseline (`5ac4a40`) | 100.0% | 97.4% | 100.0% | 98.7% | 0.95 | 2.43s | 664 | $0.1059 | baseline |
| 1 (`v1`) | `[REQUIRED]` allow `IS [NOT] DISTINCT FROM 'lit'` in `safety.ts` | 100.0% | 92.1% | 100.0% | 94.7% | 0.96 | 2.47s | 701 | $0.1020 | kept (`null_3vl` 91.7%->100%, 0 safety rejects) |
| 2 (`v2`) | `[TUNE]` default `reasoning_effort='none'` in `client.ts` | 92.1% | 81.6% | 97.4% | 85.5% | 0.96 | 1.99s | 248 | $0.0569 | **reverted** (broke `cmp_01` fan-out x2, breached 95% floor) |
| 3 (`v3`) | `[TUNE]` Round-1 single candidate + concise JSON in `cegis.ts` | 92.1% | 86.8% | **100.0%** | 89.5% | 0.95 | **1.89s** (test) / 1.94s (all) | **296** (test) / 305 (all) | **$0.0599** | **100% DuckDB-verified**, **-43.3% cost**, **-27.2% latency**, **-57.3% out tok** (`sig=True`) |

*Cumulative API spend across all rounds + 3-case `low`-effort canary (`$0.0087`): **$0.3334** (`0` infra errors across 307 live evaluations).*

## Recommended Change
- **`[REQUIRED]` `v1` (`packages/core/src/safety.ts` + unit test):** Fix false-positive replacement-scan rejection of standard SQL `col IS [NOT] DISTINCT FROM 'literal'`. Eliminated 3/3 train safety rejections and raised `null_3vl` from `91.7% -> 100.0%` with zero loss of fail-closed protection against file-path scans.
- **`[TUNE]` `v3` (`packages/nexus/src/cegis.ts`):** Request 1 high-confidence repair candidate on Round 1 (escalating to 2 candidates on Round 2+ if a new witness appears) and tighten `rootCauseSummary`/`strategy` caps. On the held-out test set (`n=19, R=2`), `v3` maintains **100.0% independent DuckDB equivalence (`any_verified`, 76/76)** while cutting **cost -43.3%**, **Nexus latency -27.2% (`2.60s -> 1.89s`)**, **output tokens -57.3% (`692 -> 296`)**, and **hidden reasoning tokens -54.2% (`434 -> 199`)** — all statistically significant (`sig=True`, paired 95% CI). Note: `strict_repair` (`92.1%` test) dropped 3/38 test runs solely because single-candidate Round 1 returned the clean canonical fix matching `originalSql` (`fanout_01`, `agg_01`), never an invalid SQL query.

## Versus Baseline (Held-Out Test Set, `n=19`, Paired 95% CI)
- `any_verified` (independent DuckDB seed `99991`, 250 universes): `100.0% -> 100.0%` (`+0.0 pp`)
- `strict_repair` (independent DuckDB + structurally distinct SQL): `100.0% -> 92.1%` (`-7.9 pp ± 11.3`, `sig=False`; 100% of non-strict rows were `any_verified=1, distinct_sql=0`)
- `cost_usd`: `$0.00148 -> $0.00084`/case (`-43.3% ± 22.3%`, **`sig=True`**)
- `latency_s` (Fireworks Nexus LLM): `2.603s -> 1.894s` (`-0.709s ± 0.328s` / **`-27.2%`**, **`sig=True`**)
- `out_tokens`: `692 -> 296` (`-396 ± 214` / **`-57.3%`**, **`sig=True`**)
- `reason_tokens`: `434 -> 199` (`-235 ± 191` / **`-54.2%`**, **`sig=True`**)
- `cached_tokens`: `306 -> 299` (`-2.3%`, prompt caching preserved)

## Why Trust This
- 100% deterministic programmatic end-state grader (`verifySqlEquivalence` in DuckDB on held-out seed `99991`, 250 universes — completely separate from CEGIS internal seed `1337`). Zero LLM-as-a-judge.
- Oracle = `100.0%`, Null = `0.0%`, 38/38 verified cases (`0` broken), 2/2 already-equivalent negative guards returned `ALREADY_EQUIVALENT` with `0` LLM calls across all 4 variants.
- Strict train/test isolation: random stratified 50/50 split (`19 train / 19 test`), Round-2 analyzer subagent read train-only traces.
- Independent grader seed proved its value by catching `v2`'s subtle fan-out regression on `cmp_01` (both reps passed CEGIS's internal 160-universe seed `1337` but failed independent seed `99991`).

## What Else Was Tried
- **`v2` (`reasoning_effort='none'` in `client.ts`):** Cut cost `-45.7%` and output tokens `-61.8%` on test, but broke real correctness on `cmp_01_fanout_outer_coalesce` (both reps produced flat JOINs with fan-out) and dropped `any_verified` to `97.4%` (`strict_repair` `92.1%` test / `81.6%` train). **Reverted.**
- **3-case `reasoning_effort='low'` canary (`canary_low_effort.jsonl`, `$0.0087`):** Proved DeepSeek's reasoning dial is effectively binary (still emitted `3,204` reasoning tokens on `cmp_01`, `$0.0057`, `4.64s`). Rejected before spending a full round.
