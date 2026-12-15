# RewriteWitness UI Design Brief

## Subject & Vernacular
Precision SQL equivalence verification & CEGIS repair workbench for backend developers, analytics engineers, and AI-assisted coders. Feels like a calibrated engineering instrument (DuckDB / Stripe Docs / AeroPulses clinical studio precision), never a marketing landing page or generic SaaS dashboard.

## Declared Direction (Concrete Tokens)
- **Canvas primary:** `#FFFFFF` (crisp studio white)
- **Technical band surface:** `#F4F6F9` (cool architectural slate wash for full-bleed alternating strips and table headers)
- **Primary ink:** `#0F172A` | **Secondary ink:** `#475569` | **Hairline divider:** `#CBD5E1` | **Strong structural rule:** `#0F172A` (2px top edge on Witness Stage)
- **Primary action color (single accent):** `#1D4ED8` (blueprint cobalt; hover `#1E40AF`)
- **Semantic oracle signals (ONLY on real verification results, never decorative):**
  - Divergent / witness defect: `#B91C1C` text on `#FEF2F2` wash, `3px solid #DC2626` left structural rail
  - Verified equivalent / repaired: `#047857` text on `#ECFDF5` wash, `3px solid #059669` left structural rail
  - Warning / fail-closed notice: `#92400E` text on `#FFFBEB` wash, `3px solid #D97706` left structural rail
- **Typography (100% self-hosted via @fontsource):**
  - UI & headings: `'Plus Jakarta Sans Variable', sans-serif` (sentence case everywhere; clean visual hierarchy)
  - SQL editors, witness table cells, NULL badges, numeric metrics ONLY: `'IBM Plex Mono', monospace` with `font-variant-numeric: tabular-nums`
- **Radius & Elevation System:**
  - `0px` on full-bleed structural horizontal bands; `4px` on interactive controls (buttons, inputs, code panes, witness tables). Zero drop shadows, zero floating white cards on gray backgrounds.
- **One Bold Signature Element:**
  - The full-bleed **Witness & CEGIS Stage** directly below the 50/50 SQL editor: displays the delta-minimized 2–4 row counterexample database tables (with SQL `NULL` cells highlighted distinctly from `""`) side-by-side against the divergent Original vs Rewrite result tables, plus live SSE-streamed Fireworks Nexus CEGIS repair rounds converging from crimson (Divergent) to emerald (0/200 universes + real Chinook verified).

## Literal Anti-Slop Bans (Zero Tolerance)
- NO cream/paper background (`#F4F1EA`) + serif + terracotta/oxblood.
- NO dark terminal background + acid-green/amber accent.
- NO broadsheet newspaper layout.
- NO SaaS rounded-card grid (`rounded-xl shadow-md` boxes).
- NO tracked ALL-CAPS eyebrow labels (`text-transform: uppercase; letter-spacing: 0.1em`), NO middle-dot meta chains (`·`), NO `"WORD — fragment"` labels, NO `"→"` appended to links/buttons, NO emoji or icons next to section headings, NO Inter/Roboto/Space Grotesk/Fraunces.
- NO fabricated or placeholder numbers: every metric must bind directly to a real JSON field from `/api/health`, `/api/presets`, `/api/verify`, `/api/repair/stream`, `/api/optimize/stream`, or `/api/replay-witness`.
- Busy buttons keep full opacity (`opacity: 1; cursor: progress`) — never faded grey `:disabled { opacity: 0.4 }`.
- Responsive at both `1440px` desktop and `390px` mobile with `scrollWidth === clientWidth` (zero horizontal overflow; tables scroll cleanly inside their own container).

## Real API Field Bindings
- Top bar status: `GET /api/health` (`duckdbReady`, `chinookAvailable`, `nexusConfigured`, `model`, `providers`)
- Presets & real Chinook stats: `GET /api/presets` (`presets[]`, `chinook.Invoice.rows`, `chinook.Invoice.nulls.BillingState`, `chinook.Track.rows`)
- Verify: `POST /api/verify` -> `report.{verdict, equivalent, category, universesRun, universesRequested, divergences, firstDivergence.{strategy, originalRowsBeforeMinimize, minimalRows, witness.tables, diff.{onlyInOriginal, onlyInRewrite, origRowCount, rewriteRowCount, columnMismatch, orderMismatch}}, realDataset.{equivalent, origRowCount, rewriteRowCount, error}, benchmark.{origMs, rewriteMs, speedup, runs}, warnings, errors, scopeSummary, limitations, witnessSql, elapsedMs, seed}`
- Fresh DuckDB replay: `POST /api/replay-witness` -> `report.{equivalent, originalRows, rewriteRows, originalColumns, rewriteColumns, originalError, rewriteError, diff}`
- Live CEGIS Repair SSE: `POST /api/repair/stream` -> streams `CegisProgressEvent` (`round_start`, `nexus_response`, `candidate_verified`, `round_complete`, `done` with `result: CegisRepairResult`)
- Live Optimize & Prove SSE: `POST /api/optimize/stream` -> streams `CegisProgressEvent` (`done` with `optimizeResult: OptimizeProveResult`)
