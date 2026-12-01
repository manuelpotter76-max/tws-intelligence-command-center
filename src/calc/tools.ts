import { Dec } from "./decimal";
import { Calc, isValue, type ToolResult } from "./result";

/**
 * Deterministic calculators from the RC.10 library (pinned commit 96a408a).
 * Each implements the formulas in its TWS-DT specification exactly; comments
 * quote the rule being applied. Results are diagnostics, not recommendations
 * or forecasts.
 */

type Raw = Record<string, unknown>;
const P = (n: string) => Dec.parse(n);
const HUNDRED = P("100");

// ---------------------------------------------------------------------------
// TWS-DT-003 Business Economics Calculator (D01)
// ---------------------------------------------------------------------------
export function dt003(raw: Raw): ToolResult {
  const c = new Calc("TWS-DT-003", raw, [
    "Numerator and denominator share cohort and definitions.",
    "Contribution is before fixed overhead; not net profit.",
  ]);
  const R = c.nonneg("revenue_per_customer");
  const V = c.nonneg("variable_cost");
  const B = c.nonneg("reserved_contribution");
  const A = c.nonneg("acquisition_spend");
  const N = c.count("new_customers");
  const L = c.count("inquiries");
  const Q = c.count("qualified_inquiries", false);
  const K = c.count("booked_appointments", false);
  const C = c.count("completed_appointments", false);
  const S = c.count("customers_from_completed", false);
  if (c.errors.length) return c.result();

  const contribution = R!.sub(V!);
  c.set("contribution", contribution, "USD");
  c.set("breakeven_cac", contribution, "USD"); // marginal break-even CAC = R - V
  const target = contribution.sub(B!); // target CAC ceiling = R - V - B
  c.set("target_cac", target, "USD");
  if (!target.isPos()) {
    c.warnings.push("Target CAC ceiling is zero or negative: not viable under these assumptions.");
    c.blocks.push("no_positive_spend_recommendation");
  }
  c.ratio("actual_cac", A, N, "USD");
  c.ratio("cpl", A, L, "USD");
  c.ratio("qualified_cpl", A, Q, "USD");
  // target raw CPL = target CAC x (N/L), only if matched cohort and stable conversion assumptions
  if (!c.bool("cohort_matched")) c.unavailable("target_cpl", "requires a matched cohort (cohort_matched = true)");
  else if (L!.isZero()) c.unavailable("target_cpl", "denominator is zero");
  else if (!target.isPos()) c.unavailable("target_cpl", "target CAC is not positive");
  else c.set("target_cpl", target.mul(N!).div(L!), "USD");
  c.ratio("booking_rate", K, Q, "ratio", 4);
  c.ratio("completion_rate", C, K, "ratio", 4);
  c.ratio("close_rate", S, C, "ratio", 4);
  return c.result();
}

/** DT-003 scenario grid: expected jobs = min(capacity, leads x booking x completion x close). */
export function dt003Scenario(raw: Raw): ToolResult {
  const c = new Calc("TWS-DT-003/scenario", raw, ["Expected values can be fractional.", "Opportunities must not overlap."]);
  const leads = c.nonneg("incremental_qualified_leads");
  const b = c.rate("booking_rate");
  const k = c.rate("completion_rate");
  const s = c.rate("close_rate");
  const cap = c.nonneg("capacity_limit");
  const contrib = c.num("contribution_per_customer");
  const costs = c.nonneg("incremental_costs");
  if (c.errors.length) return c.result();
  const uncapped = leads!.mul(b!).mul(k!).mul(s!);
  const jobs = Dec.min(cap!, uncapped);
  if (uncapped.cmp(cap!) > 0) c.warnings.push("Capacity limits expected jobs.");
  c.set("expected_jobs", jobs, "count", 2);
  c.set("net_incremental_contribution", jobs.mul(contrib!).sub(costs!), "USD");
  return c.result();
}

// ---------------------------------------------------------------------------
// TWS-DT-016 Diagnostic Delivery Cost and Resource Model (R05)
// ---------------------------------------------------------------------------
export function dt016(raw: Raw): ToolResult {
  const c = new Calc("TWS-DT-016", raw, [
    "Loaded rates define which overhead is included; avoid double counting.",
    "Delivery contribution is not net profit.",
  ]);
  const hours = c.nonneg("labor_hours");
  const rate = c.nonneg("loaded_rate");
  const direct = c.nonneg("direct_costs");
  const revenue = c.nonneg("net_revenue");
  const target = c.rate("target_margin", false, { below1: true });
  if (c.errors.length) return c.result();

  // Delivery cost = sum(hours x loaded rate) + direct nonlabor costs
  const cost = hours!.mul(rate!).add(direct!);
  c.set("delivery_cost", cost, "USD");
  const contribution = revenue!.sub(cost);
  c.set("delivery_contribution", contribution, "USD");
  if (contribution.isNeg()) c.warnings.push("Delivery cost exceeds revenue.");
  // margin = contribution / net revenue when revenue > 0
  if (revenue!.isPos()) c.set("delivery_margin_pct", contribution.div(revenue!).mul(HUNDRED), "percent");
  else c.unavailable("delivery_margin_pct", "net revenue is zero (free prospecting: track cost per outcome instead)");

  if (!target) {
    c.unavailable("target_cost_ceiling", "no target margin given");
    c.unavailable("labor_hours_ceiling", "no target margin given");
  } else {
    // Target cost ceiling = net revenue x (1 - target margin)
    const ceiling = revenue!.mul(Dec.ONE.sub(target));
    c.set("target_cost_ceiling", ceiling, "USD");
    // Labor hours ceiling = (ceiling - direct costs) / blended loaded rate, if positive
    const room = ceiling.sub(direct!);
    if (rate!.isZero()) c.unavailable("labor_hours_ceiling", "loaded rate is zero");
    else if (!room.isPos()) c.unavailable("labor_hours_ceiling", "direct costs use up the whole ceiling");
    else c.set("labor_hours_ceiling", room.div(rate!), "hours", 3);
    if (cost.cmp(ceiling) > 0) c.warnings.push("Delivery cost is above the target cost ceiling.");
  }
  return c.result();
}

// ---------------------------------------------------------------------------
// TWS-DT-036 Pricing and Contribution Calculator (D08)
// ---------------------------------------------------------------------------
export function dt036(raw: Raw): ToolResult {
  const c = new Calc("TWS-DT-036", raw, [
    "Same horizon, currency and customer basis for all inputs.",
    "Price floor is a cost floor, not willingness to pay.",
    "Discount assumes the same collection and refund proportions.",
  ]);
  const Pr = c.nonneg("net_revenue");
  const D = c.nonneg("delivery_cost");
  const A = c.nonneg("acquisition_cost");
  const F = c.nonneg("other_fixed_cost");
  const f = c.rate("proportional_fee");
  const m = c.rate("target_margin", false, { below1: true });
  const d = c.rate("discount", false);
  if (c.errors.length) return c.result();

  const costs = D!.add(A!).add(F!);
  // C = P*(1-f) - D - A - F
  const contribution = Pr!.mul(Dec.ONE.sub(f!)).sub(costs);
  c.set("contribution", contribution, "USD");
  if (contribution.isNeg()) c.warnings.push("Contribution is negative.");
  // margin = C/P if P > 0
  if (Pr!.isPos()) c.set("contribution_margin_pct", contribution.div(Pr!).mul(HUNDRED), "percent");
  else c.unavailable("contribution_margin_pct", "revenue is zero");

  // Floor P = (D+A+F)/(1-m-f) if denominator positive; round up to meet the target
  if (!m) c.unavailable("price_floor", "no target margin given");
  else {
    const denom = Dec.ONE.sub(m).sub(f!);
    if (!denom.isPos()) c.unavailable("price_floor", "1 - target margin - fee is zero or negative");
    else c.set("price_floor", costs.div(denom), "USD", 2, "half_up");
  }

  if (!d) {
    for (const k of ["discounted_revenue", "discounted_contribution", "additional_volume_needed_pct"]) {
      c.unavailable(k, "no discount given");
    }
  } else {
    const P2 = Pr!.mul(Dec.ONE.sub(d)); // P' = P*(1-d)
    const C2 = P2.mul(Dec.ONE.sub(f!)).sub(costs); // C' = P'*(1-f)-D-A-F
    c.set("discounted_revenue", P2, "USD");
    c.set("discounted_contribution", C2, "USD");
    // additional volume % = 100*(C/C' - 1), only when both positive
    if (contribution.isPos() && C2.isPos()) {
      c.set("additional_volume_needed_pct", contribution.div(C2).sub(Dec.ONE).mul(HUNDRED), "percent");
    } else c.unavailable("additional_volume_needed_pct", "contribution before or after the discount is not positive");
  }
  return c.result();
}

// ---------------------------------------------------------------------------
// TWS-DT-072 Acquisition Economics and Budget Allocation Calculator (D17)
// ---------------------------------------------------------------------------
export function dt072(raw: Raw): ToolResult {
  const c = new Calc("TWS-DT-072", raw, [
    "Common currency, matured cohort, horizon and nonoverlapping costs.",
    "Attributed CAC is not incremental CAC.",
  ]);
  const media = c.nonneg("media");
  const production = c.nonneg("production");
  const labor = c.nonneg("labor_agency_systems");
  const otherAcq = c.nonneg("other_acquisition");
  const customers = c.count("new_customers");
  const revenue = c.nonneg("collected_revenue");
  const variable = c.nonneg("variable_fulfillment_cost");
  const otherNonAcq = c.nonneg("other_nonacquisition_cost");
  const residual = c.nonneg("desired_residual_per_customer", false);
  if (c.errors.length) return c.result();

  // A = sum scoped nonoverlapping costs
  const A = media!.add(production!).add(labor!).add(otherAcq!);
  c.set("total_acquisition_cost", A, "USD");
  // P = collected revenue - variable fulfillment - other nonacquisition costs
  const Pc = revenue!.sub(variable!).sub(otherNonAcq!);
  c.set("premarketing_contribution", Pc, "USD");
  const net = Pc.sub(A);
  c.set("net_contribution", net, "USD");
  if (net.isNeg()) c.warnings.push("Net contribution is negative.");
  c.ratio("fully_loaded_cac", A, customers, "USD");
  c.ratio("media_cps", media, customers, "USD");
  // Allowable CAC = per-customer preacquisition contribution - desired residual
  if (!residual) c.unavailable("allowable_cac", "no desired residual given");
  else if (customers!.isZero()) c.unavailable("allowable_cac", "denominator is zero");
  else {
    const allowable = Pc.div(customers!).sub(residual);
    c.set("allowable_cac", allowable, "USD");
    if (!allowable.isPos()) {
      c.warnings.push("Allowable CAC is zero or negative.");
      c.blocks.push("no_positive_spend_recommendation");
    }
  }
  return c.result();
}

/** DT-072 tested spend levels: net per level, best tested level, marginal CAC between levels, capacity cap. */
export function dt072SpendLevels(raw: Raw): ToolResult {
  const c = new Calc("TWS-DT-072/spend-levels", raw, [
    "Best tested level, not a continuous optimum.",
    "Not a forecast; test and approval required.",
  ]);
  const unit = c.num("contribution_per_customer");
  const cap = c.count("capacity_customers", false);
  const levels = Array.isArray(raw.levels) ? (raw.levels as Raw[]) : null;
  if (!levels || levels.length < 2) c.errors.push({ field: "levels", message: "need at least two spend levels" });
  const rows: { spend: Dec; customers: Dec }[] = [];
  (levels ?? []).forEach((l, i) => {
    const sub = new Calc("", l);
    const spend = sub.nonneg("spend");
    const cust = sub.count("customers");
    for (const e of sub.errors) c.errors.push({ field: `levels[${i}].${e.field}`, message: e.message });
    if (spend && cust) rows.push({ spend, customers: cust });
  });
  for (let i = 1; i < rows.length; i++) {
    if (rows[i]!.spend.cmp(rows[i - 1]!.spend) <= 0) c.errors.push({ field: `levels[${i}].spend`, message: "spend levels must increase" });
  }
  if (c.errors.length) return c.result();

  let best = 0;
  let bestNet: Dec = Dec.ZERO;
  const cappedOf = (d: Dec) => (cap && d.cmp(cap) > 0 ? cap : d);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const capped = cappedOf(r.customers);
    if (capped !== r.customers) c.warnings.push(`Level ${i}: customers capped at capacity ${cap!.exact()}.`);
    const net = capped.mul(unit!).sub(r.spend);
    c.set(`net_at_level_${i}`, net, "USD");
    if (i === 0 || net.cmp(bestNet) > 0) {
      bestNet = net;
      best = i;
    }
    if (i > 0) {
      const prev = rows[i - 1]!;
      const dCust = capped.sub(cappedOf(prev.customers));
      c.ratio(`marginal_cac_${i - 1}_to_${i}`, r.spend.sub(prev.spend), dCust, "USD");
      c.set(`extra_net_${i - 1}_to_${i}`, dCust.mul(unit!).sub(r.spend.sub(prev.spend)), "USD");
    }
  }
  c.set("best_tested_spend", rows[best]!.spend, "USD");
  c.set("best_tested_net", bestNet, "USD");
  return c.result();
}

// ---------------------------------------------------------------------------
// TWS-DT-092 Financial KPI Target Calculator (D22)
// ---------------------------------------------------------------------------
export function dt092(raw: Raw): ToolResult {
  const c = new Calc("TWS-DT-092", raw, [
    "Stage probabilities come from a matched, mature, eligible cohort.",
    "A ceiling is a maximum, not an operating target or observed performance.",
  ]);
  const V = c.nonneg("revenue_per_customer");
  const m = c.num("preacquisition_margin");
  const b = c.num("residual_margin");
  const C = c.nonneg("other_acquisition_cost");
  const buffer = c.rate("buffer", false, { below1: true });
  const stages = (raw.stages && typeof raw.stages === "object" ? raw.stages : {}) as Raw;
  const probs: [string, Dec][] = [];
  for (const [name, v] of Object.entries(stages)) {
    if (!/^[a-z_]{1,30}$/.test(name)) {
      c.errors.push({ field: `stages.${name}`, message: "stage names are lowercase words" });
      continue;
    }
    const sub = new Calc("", { p: v });
    const p = sub.rate("p");
    if (sub.errors.length) c.errors.push({ field: `stages.${name}`, message: sub.errors[0]!.message });
    else probs.push([name, p!]);
  }
  if (V && V.isZero()) c.errors.push({ field: "revenue_per_customer", message: "must be above zero for percentage-based planning" });
  if (c.errors.length) return c.result();

  // Allowable total CAC = V*(m-b); allowable media CPS = total - C
  const total = V!.mul(m!.sub(b!));
  const media = total.sub(C!);
  c.set("allowable_total_cac", total, "USD");
  c.set("allowable_media_cps", media, "USD");
  if (!media.isPos()) {
    // report signed allowance; block positive media recommendation, not a negative cost target
    c.warnings.push("Media allowance is zero or negative.");
    c.blocks.push("no_positive_media_recommendation");
    for (const [name] of probs) c.unavailable(`ceiling_${name}`, "media allowance is not positive");
    if (buffer) c.unavailable("operating_media_cps", "media allowance is not positive");
  } else {
    // Stage media ceiling = positive media allowance * p (valid p = 0 gives zero)
    for (const [name, p] of probs) c.set(`ceiling_${name}`, media.mul(p), "USD");
    if (buffer) {
      const op = media.mul(Dec.ONE.sub(buffer));
      c.set("operating_media_cps", op, "USD");
      for (const [name, p] of probs) c.set(`operating_${name}`, op.mul(p), "USD");
    }
  }
  return c.result();
}

// ---------------------------------------------------------------------------
// TWS-DT-100 Reverse Growth Planning Calculator (D24)
// ---------------------------------------------------------------------------
export function dt100(raw: Raw): ToolResult {
  const c = new Calc("TWS-DT-100", raw, [
    "No guaranteed target or calendar cash forecast.",
    "Rates come from consistent, matched scope.",
  ]);
  const R = c.nonneg("target_revenue");
  const V = c.nonneg("value_per_customer");
  const a = c.rate("lead_to_book");
  const h = c.rate("book_to_held");
  const cr = c.rate("held_to_realized");
  const p = c.nonneg("media_cpl");
  const m = c.num("contribution_margin");
  const b = c.num("residual_margin");
  const other = c.nonneg("other_acquisition_cost", false) ?? Dec.ZERO;
  const capacity = c.count("capacity_customers", false);
  if (V && V.isZero()) c.errors.push({ field: "value_per_customer", message: "must be above zero" });
  if (c.errors.length) return c.result();

  if (R!.isZero()) {
    // Zero target -> zero required customers/leads/media even if rates are zero
    c.setCount("required_customers", 0n, "ceil to whole customers");
    c.setCount("required_leads", 0n, "ceil to whole leads");
    c.set("estimated_media", Dec.ZERO, "USD");
    c.set("acquisition_ceiling", Dec.ZERO, "USD");
    c.set("remaining_allowance", other.neg(), "USD");
    return c.result();
  }
  const customers = R!.div(V!).ceilInt(); // ceil(R/V)
  c.setCount("required_customers", customers, "ceil to whole customers");
  const product = a!.mul(h!).mul(cr!);
  const ceiling = Dec.of(customers).mul(V!).mul(m!.sub(b!)); // customers*V*(m-b)
  c.set("acquisition_ceiling", ceiling, "USD");
  if (product.isZero()) {
    c.unavailable("required_leads", "conversion rates multiply to zero");
    c.unavailable("estimated_media", "conversion rates multiply to zero");
    c.unavailable("remaining_allowance", "conversion rates multiply to zero");
    c.blocks.push("plan_blocked");
  } else {
    const leads = Dec.of(customers).div(product).ceilInt(); // ceil(customers/(a*h*c))
    c.setCount("required_leads", leads, "ceil to whole leads");
    const media = Dec.of(leads).mul(p!);
    c.set("estimated_media", media, "USD");
    const remaining = ceiling.sub(media).sub(other);
    c.set("remaining_allowance", remaining, "USD");
    if (!remaining.isPos()) {
      c.warnings.push("Allowance is used up: plan shows a shortfall.");
      c.blocks.push("plan_blocked");
    }
  }
  if (capacity && Dec.of(customers).cmp(capacity) > 0) {
    c.warnings.push(`Capacity shortfall: ${customers} customers needed, capacity ${capacity.exact()}.`);
    if (!c.blocks.includes("plan_blocked")) c.blocks.push("plan_blocked");
  }
  return c.result();
}

// ---------------------------------------------------------------------------
// 7C funnel costs: CPL / CPA / CPV / CPS from one spend and stage counts
// ---------------------------------------------------------------------------
export function funnelCosts(raw: Raw): ToolResult {
  const c = new Calc("7C/funnel-costs", raw, ["Spend and every stage count share the same cohort and period."]);
  const spend = c.nonneg("spend");
  const stages: [string, string][] = [
    ["leads", "cpl"],
    ["appointments", "cpa"],
    ["visits", "cpv"],
    ["sales", "cps"],
  ];
  const counts = stages.map(([s]) => c.count(s, false));
  if (c.errors.length) return c.result();
  stages.forEach(([s, out], i) => {
    if (counts[i] === null) c.unavailable(out, `${s} not provided`);
    else c.ratio(out, spend, counts[i]!, "USD");
  });
  return c.result();
}

export const TOOLS = {
  "TWS-DT-003": dt003,
  "TWS-DT-003/scenario": dt003Scenario,
  "TWS-DT-016": dt016,
  "TWS-DT-036": dt036,
  "TWS-DT-072": dt072,
  "TWS-DT-072/spend-levels": dt072SpendLevels,
  "TWS-DT-092": dt092,
  "TWS-DT-100": dt100,
  "7C/funnel-costs": funnelCosts,
} as const;
export type ToolId = keyof typeof TOOLS;

export function runTool(tool: string, inputs: Raw): ToolResult {
  const fn = (TOOLS as Record<string, (r: Raw) => ToolResult>)[tool];
  if (!fn) {
    return {
      status: "invalid",
      tool,
      version: "",
      inputs,
      outputs: {},
      warnings: [],
      assumptions: [],
      errors: [{ field: "tool", message: "unknown tool" }],
      blocks: [],
    };
  }
  return fn(inputs);
}

export { isValue };
