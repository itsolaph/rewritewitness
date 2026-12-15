# RewriteWitness CEGIS Repair — Eval Metrics & Grader Contract

## Flow Under Test
- **Entry point:** `repairWithCegis()` in `packages/nexus/src/cegis.ts` (same function invoked by `POST /api/repair`, `POST /api/repair-stream`, and `rw repair`).
- **Model routing:** Fireworks Nexus (`FIREWORKS_MODEL=auto`, `x-nexus-providers: fireworks`, open weights only). Actual routed model(s) are recorded per case from the API response.
- **Grader:** 100% deterministic programmatic end-state verifier (`verifySqlEquivalence` in `@rewritewitness/core` running in-process DuckDB on an **independent held-out fuzzer seed `99991`, `maxUniverses=250`** — distinct from CEGIS's internal seed `1337`, `maxUniverses=160`). Zero LLM-as-a-judge.

## Quality Metrics (`grade` dict)
1. **`strict_repair` (PRIMARY headline metric, binary 0/1):**
   - For divergent cases (36 cases across 6 SQL bug families): `1` iff `status === 'REPAIRED_AND_VERIFIED'` AND accepted SQL is structurally distinct from `originalSql` (whitespace/case-normalized — prevents trivial cheating by echoing `originalSql` verbatim) AND passes independent DuckDB verification (`seed=99991, maxUniverses=250`).
   - For already-equivalent negative guards (2 cases): `1` iff `status === 'ALREADY_EQUIVALENT'` AND `nexus.totalCalls === 0` (proves zero false-positive LLM spend).
2. **`any_verified` (binary 0/1):** `1` iff accepted SQL passes independent DuckDB verification even if verbatim `originalSql` fallback was used.
3. **`round1_pass` (binary 0/1):** `1` iff `strict_repair === 1` AND completed in `<= 1` CEGIS round (measures 1-shot root-cause precision).
4. **`distinct_sql` (binary 0/1):** `1` iff accepted SQL is structurally distinct from `originalSql`.

## Side-Channel Perf Fields (Reported as Absolutes First)
- `cost_usd`: exact Fireworks Nexus measured USD per case (including billed failed attempts from `errors.jsonl`).
- `latency_s`: Nexus LLM latency in seconds (excluding DuckDB verification overhead, tracked separately in `wall_s`).
- `tool_calls`: number of Nexus API calls / CEGIS rounds per case.
- `out_tokens`: completion tokens per case.

## Failure & Error Separation
- Infrastructure failures (HTTP 429/5xx, timeouts, network errors) go to `errors.jsonl` and never pollute `results.jsonl` as score `0`.
- Model failures (malformed JSON, unsafe SQL, exhausted rounds, verbatim fallback, or failing independent DuckDB verification) score `strict_repair = 0` with explicit cause in `meta.errors` and `explanation.strict_repair`.
