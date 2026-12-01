# ADR-0004: Deterministic calculators (M3)

Status: accepted for M3, 2026-12-01 (owner authorized M3 in chat, 11:02 ET)

Requirements: FR05, FR06, DATA01-02, DBSEC-15 (numeric lineage), 7C "Tool and calculation contracts", TWS-DT-003/016/036/072/092/100 (RC.10, commit 96a408a).

## Decision

- **Exact arithmetic:** all calculator math uses an exact rational type on BigInt (`src/calc/decimal.ts`). Inputs are plain decimal strings. Exponents, NaN and Infinity are rejected. Nothing touches floating point. Values are rounded only for display, with the rule recorded on every output (half-up to cents by default; price floors round up, per DT-036; required customers and leads round up to whole numbers, per DT-100).
- **Typed results:** every call returns tool ID, calculator version, the inputs, outputs with value, exact fraction, unit and rounding rule, plus warnings, assumptions, validation errors and advice blocks.
- **Invalid vs unavailable:** bad or missing required inputs make the whole result `invalid`, with no outputs. A zero denominator or an unmet precondition makes that one output `unavailable` with a reason, never zero (DATA01).
- **Advice blocks:** where a spec says a nonpositive allowance must not produce a spend recommendation (DT-003, DT-072, DT-092) or a plan is infeasible (DT-100), the signed value is still reported and a block is attached. The calculator never invents a negative cost target.
- **Formulas follow the specs literally,** and each spec's published examples are the golden tests.
- **Calculators are pure functions with no I/O.** Storing runs and imports is separate (M3-3/M3-4).
- **No live connectors.** Imports in M3 are synthetic, normalized fixtures only.

## Not implemented

- "Management fee scenario" appears in the 7C list of initial functions, but RC.10 has no formula or fixture for it. It's left out rather than invented. Flagged in the M3 report.

## Reviewer

The owner's waiver of the independent reviewer (ADR-0003) was recorded for M2. For M3, the owner continues to approve merges in chat. Confirmation requested in chat on 2026-12-01. Independent review stays mandatory at M5.
