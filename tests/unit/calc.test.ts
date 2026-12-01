import { describe, expect, it } from "vitest";
import { Dec } from "@/calc/decimal";
import { isValue, type ToolResult } from "@/calc/result";
import { dt003, dt003Scenario, dt016, dt036, dt072, dt072SpendLevels, dt092, dt100, funnelCosts, runTool } from "@/calc/tools";

// DATA01 and the golden fixtures published in the RC.10 tool specifications
// (TWS-DT-003/016/036/072/092/100) and the 7C tool contract. Synthetic numbers only.

const values = (r: ToolResult) =>
  Object.fromEntries(Object.entries(r.outputs).map(([k, o]) => [k, isValue(o) ? o.value : "unavailable"]));

describe("exact decimals", () => {
  it("no floating-point drift", () => {
    expect(Dec.parse("0.1").add(Dec.parse("0.2")).exact()).toBe("3/10");
    expect(Dec.parse("0.1").add(Dec.parse("0.2")).cmp(Dec.parse("0.3"))).toBe(0);
  });

  it("documented rounding modes", () => {
    const x = Dec.parse("255").div(Dec.parse("0.47")); // 542.5531...
    expect(x.toFixed(2, "half_up")).toBe("542.55");
    expect(x.toFixed(2, "ceil")).toBe("542.56");
    expect(x.toFixed(2, "floor")).toBe("542.55");
    expect(Dec.parse("2.345").toFixed(2)).toBe("2.35");
    expect(Dec.parse("-2.345").toFixed(2)).toBe("-2.35");
    expect(Dec.parse("-0.004").toFixed(2)).toBe("0.00");
    expect(Dec.parse("30").div(Dec.parse("0.09")).ceilInt()).toBe(334n);
  });

  it("rejects anything that is not a plain decimal", () => {
    for (const bad of ["1e3", "NaN", "Infinity", "", " ", "1,000", "0x10", "--1", "1."]) {
      expect(() => Dec.parse(bad)).toThrow();
    }
  });
});

describe("TWS-DT-003 business economics", () => {
  const base = {
    revenue_per_customer: "8000",
    variable_cost: "5200",
    reserved_contribution: "1400",
    acquisition_spend: "20000",
    new_customers: "20",
    inquiries: "100",
    cohort_matched: true,
  };

  it("spec QA example", () => {
    const r = dt003(base);
    expect(r.status).toBe("success");
    expect(values(r)).toMatchObject({
      contribution: "2800.00",
      breakeven_cac: "2800.00",
      target_cac: "1400.00",
      actual_cac: "1000.00",
      cpl: "200.00",
      target_cpl: "280.00",
    });
  });

  it("target CPL needs a matched cohort", () => {
    const r = dt003({ ...base, cohort_matched: false });
    expect(r.outputs.target_cpl).toMatchObject({ unavailable: true });
  });

  it("DATA01: zero denominators are unavailable, never zero", () => {
    const r = dt003({ ...base, new_customers: "0", inquiries: "0", qualified_inquiries: "0", booked_appointments: "0" });
    for (const k of ["actual_cac", "cpl", "qualified_cpl", "target_cpl", "booking_rate"]) {
      expect(r.outputs[k]).toMatchObject({ unavailable: true });
    }
  });

  it("a nonpositive target CAC is flagged and blocks spend advice", () => {
    const r = dt003({ ...base, reserved_contribution: "3000" });
    expect(values(r).target_cac).toBe("-200.00");
    expect(r.blocks).toContain("no_positive_spend_recommendation");
  });

  it("scenario grid caps expected jobs at capacity", () => {
    const r = dt003Scenario({
      incremental_qualified_leads: "100",
      booking_rate: "0.5",
      completion_rate: "0.8",
      close_rate: "0.5",
      capacity_limit: "15",
      contribution_per_customer: "2800",
      incremental_costs: "10000",
    });
    expect(values(r)).toMatchObject({ expected_jobs: "15.00", net_incremental_contribution: "32000.00" });
    expect(r.warnings).toContain("Capacity limits expected jobs.");
  });
});

describe("TWS-DT-016 delivery cost", () => {
  const audit = { loaded_rate: "60", direct_costs: "25", net_revenue: "497", target_margin: "0.5" };
  it("spec illustration: 3 and 6 hours, 50% target", () => {
    expect(values(dt016({ ...audit, labor_hours: "3" }))).toMatchObject({
      delivery_cost: "205.00",
      delivery_contribution: "292.00",
      delivery_margin_pct: "58.75",
      target_cost_ceiling: "248.50",
      labor_hours_ceiling: "3.725",
    });
    expect(values(dt016({ ...audit, labor_hours: "6" }))).toMatchObject({
      delivery_cost: "385.00",
      delivery_contribution: "112.00",
      delivery_margin_pct: "22.54",
    });
  });
  it("L03 onboarding cost examples", () => {
    expect(values(dt016({ labor_hours: "12", loaded_rate: "60", direct_costs: "50", net_revenue: "0" })).delivery_cost).toBe("770.00");
    expect(values(dt016({ labor_hours: "24", loaded_rate: "60", direct_costs: "50", net_revenue: "0" })).delivery_cost).toBe("1490.00");
  });
  it("free prospecting: no margin ratio", () => {
    const r = dt016({ labor_hours: "3", loaded_rate: "60", direct_costs: "25", net_revenue: "0" });
    expect(r.outputs.delivery_margin_pct).toMatchObject({ unavailable: true });
  });
  it("target margin of 1 or more is invalid", () => {
    expect(dt016({ ...audit, labor_hours: "3", target_margin: "1" }).status).toBe("invalid");
  });
});

describe("TWS-DT-036 pricing and contribution", () => {
  it("spec synthetic check: 10% discount needs about 25.02% more volume", () => {
    const r = dt036({ net_revenue: "3997", delivery_cost: "2000", acquisition_cost: "0", other_fixed_cost: "0", proportional_fee: "0", discount: "0.10" });
    expect(values(r)).toMatchObject({
      discounted_revenue: "3597.30",
      discounted_contribution: "1597.30",
      additional_volume_needed_pct: "25.02",
    });
  });
  it("spec audit example: contribution 242, 50% floor 510, with 3% fee floor rounds up to 542.56", () => {
    const a = { net_revenue: "497", delivery_cost: "205", acquisition_cost: "50", other_fixed_cost: "0", target_margin: "0.5" };
    expect(values(dt036({ ...a, proportional_fee: "0" }))).toMatchObject({ contribution: "242.00", price_floor: "510.00" });
    const withFee = dt036({ ...a, proportional_fee: "0.03" });
    expect(values(withFee).price_floor).toBe("542.56");
    expect(withFee.outputs.price_floor).toMatchObject({ exact: "25500/47", rounding: "ceil, 2 decimals" });
  });
  it("7C fixture: $497 audit less 180 labor, 25 direct, 50 acquisition, 3% fee -> 227.09", () => {
    const r = dt036({ net_revenue: "497", delivery_cost: "205", acquisition_cost: "50", other_fixed_cost: "0", proportional_fee: "0.03" });
    expect(values(r).contribution).toBe("227.09");
  });
  it("zero or negative floor denominator blocks the floor; zero revenue makes margin unavailable", () => {
    const r = dt036({ net_revenue: "0", delivery_cost: "10", acquisition_cost: "0", other_fixed_cost: "0", proportional_fee: "0.5", target_margin: "0.5" });
    expect(r.outputs.price_floor).toMatchObject({ unavailable: true });
    expect(r.outputs.contribution_margin_pct).toMatchObject({ unavailable: true });
    expect(values(r).contribution).toBe("-10.00");
    expect(r.warnings).toContain("Contribution is negative.");
  });
  it("rates outside [0,1] and missing required inputs are invalid with no outputs", () => {
    const bad = dt036({ net_revenue: "497", delivery_cost: "205", acquisition_cost: "50", other_fixed_cost: "0", proportional_fee: "1.5" });
    expect(bad.status).toBe("invalid");
    expect(bad.outputs).toEqual({});
    const missing = dt036({ net_revenue: "497" });
    expect(missing.errors.map((e) => e.field)).toEqual(["delivery_cost", "acquisition_cost", "other_fixed_cost", "proportional_fee"]);
  });
});

describe("TWS-DT-072 acquisition economics", () => {
  it("Research 067 fixture: best tested level is 20,000", () => {
    const spends = [0, 5000, 10000, 15000, 20000, 25000, 30000];
    const customers = [0, 20, 35, 45, 51, 54, 55];
    const r = dt072SpendLevels({
      contribution_per_customer: "1000",
      levels: spends.map((s, i) => ({ spend: String(s), customers: String(customers[i]) })),
    });
    const v = values(r);
    expect([0, 1, 2, 3, 4, 5, 6].map((i) => v[`net_at_level_${i}`])).toEqual([
      "0.00", "15000.00", "25000.00", "30000.00", "31000.00", "29000.00", "25000.00",
    ]);
    expect(v.best_tested_spend).toBe("20000.00");
    expect(v.marginal_cac_2_to_3).toBe("500.00");
    expect(v.extra_net_2_to_3).toBe("5000.00");
  });
  it("a capacity of 40 turns that expansion into break-even", () => {
    const r = dt072SpendLevels({
      contribution_per_customer: "1000",
      capacity_customers: "40",
      levels: [
        { spend: "10000", customers: "35" },
        { spend: "15000", customers: "45" },
      ],
    });
    expect(values(r)).toMatchObject({ marginal_cac_0_to_1: "1000.00", extra_net_0_to_1: "0.00" });
  });
  it("no added customers means marginal CAC is unavailable", () => {
    const r = dt072SpendLevels({
      contribution_per_customer: "1000",
      levels: [
        { spend: "1000", customers: "5" },
        { spend: "2000", customers: "5" },
      ],
    });
    expect(r.outputs.marginal_cac_0_to_1).toMatchObject({ unavailable: true });
  });
  it("spend levels must increase; counts must be whole", () => {
    expect(dt072SpendLevels({ contribution_per_customer: "1", levels: [{ spend: "5", customers: "1" }, { spend: "5", customers: "2" }] }).status).toBe("invalid");
    expect(dt072SpendLevels({ contribution_per_customer: "1", levels: [{ spend: "5", customers: "1.5" }, { spend: "6", customers: "2" }] }).status).toBe("invalid");
  });
  it("CAC, CPS and a nonpositive allowable CAC that blocks spend advice", () => {
    const r = dt072({
      media: "6000",
      production: "1000",
      labor_agency_systems: "2000",
      other_acquisition: "1000",
      new_customers: "10",
      collected_revenue: "50000",
      variable_fulfillment_cost: "30000",
      other_nonacquisition_cost: "0",
      desired_residual_per_customer: "2500",
    });
    expect(values(r)).toMatchObject({
      total_acquisition_cost: "10000.00",
      premarketing_contribution: "20000.00",
      net_contribution: "10000.00",
      fully_loaded_cac: "1000.00",
      media_cps: "600.00",
      allowable_cac: "-500.00",
    });
    expect(r.blocks).toContain("no_positive_spend_recommendation");
  });
});

describe("TWS-DT-092 KPI targets", () => {
  it("spec fixture with stage ceilings and a 20% buffer", () => {
    const r = dt092({
      revenue_per_customer: "12000",
      preacquisition_margin: "0.35",
      residual_margin: "0.20",
      other_acquisition_cost: "300",
      buffer: "0.2",
      stages: { lead: "0.10", qualified: "0.15", appointment: "0.30", visit: "0.40", presentation: "0.50" },
    });
    expect(values(r)).toMatchObject({
      allowable_total_cac: "1800.00",
      allowable_media_cps: "1500.00",
      ceiling_lead: "150.00",
      ceiling_qualified: "225.00",
      ceiling_appointment: "450.00",
      ceiling_visit: "600.00",
      ceiling_presentation: "750.00",
      operating_media_cps: "1200.00",
      operating_lead: "120.00",
    });
  });
  it("valid p = 0 gives a zero ceiling", () => {
    const r = dt092({ revenue_per_customer: "12000", preacquisition_margin: "0.35", residual_margin: "0.20", other_acquisition_cost: "300", stages: { lead: "0" } });
    expect(values(r).ceiling_lead).toBe("0.00");
  });
  it("nonpositive allowance: signed value reported, ceilings blocked, never a negative cost target", () => {
    const r = dt092({ revenue_per_customer: "1000", preacquisition_margin: "0.10", residual_margin: "0.20", other_acquisition_cost: "0", stages: { lead: "0.5" } });
    expect(values(r).allowable_media_cps).toBe("-100.00");
    expect(r.outputs.ceiling_lead).toMatchObject({ unavailable: true });
    expect(r.blocks).toContain("no_positive_media_recommendation");
  });
  it("revenue of zero or a probability above 1 is invalid", () => {
    expect(dt092({ revenue_per_customer: "0", preacquisition_margin: "0.3", residual_margin: "0.1", other_acquisition_cost: "0" }).status).toBe("invalid");
    expect(dt092({ revenue_per_customer: "10", preacquisition_margin: "0.3", residual_margin: "0.1", other_acquisition_cost: "0", stages: { lead: "1.2" } }).status).toBe("invalid");
  });
});

describe("TWS-DT-100 reverse growth", () => {
  const plan = {
    target_revenue: "150000",
    value_per_customer: "5000",
    lead_to_book: "0.4",
    book_to_held: "0.75",
    held_to_realized: "0.3",
    media_cpl: "80",
    contribution_margin: "0.4",
    residual_margin: "0.2",
  };
  it("spec fixture: 30 customers, 334 leads, 26,720 media, 30,000 ceiling, 3,280 remaining", () => {
    const r = dt100(plan);
    expect(values(r)).toMatchObject({
      required_customers: "30",
      required_leads: "334",
      estimated_media: "26720.00",
      acquisition_ceiling: "30000.00",
      remaining_allowance: "3280.00",
    });
    expect(r.blocks).toEqual([]);
  });
  it("other costs of 4,000 leave a 720 shortfall; capacity 25 blocks the plan", () => {
    const r = dt100({ ...plan, other_acquisition_cost: "4000", capacity_customers: "25" });
    expect(values(r).remaining_allowance).toBe("-720.00");
    expect(r.blocks).toEqual(["plan_blocked"]);
    expect(r.warnings.some((w) => w.startsWith("Capacity shortfall"))).toBe(true);
  });
  it("zero target gives zero requirements even if rates are zero", () => {
    const r = dt100({ ...plan, target_revenue: "0", lead_to_book: "0" });
    expect(values(r)).toMatchObject({ required_customers: "0", required_leads: "0", estimated_media: "0.00" });
  });
  it("positive target with a zero rate product is unavailable and blocked", () => {
    const r = dt100({ ...plan, lead_to_book: "0" });
    expect(r.outputs.required_leads).toMatchObject({ unavailable: true });
    expect(r.blocks).toContain("plan_blocked");
  });
});

describe("7C funnel costs and the tool registry", () => {
  it("media 50,000: CPL 100, CPA 333.33, CPS 2,000", () => {
    const r = funnelCosts({ spend: "50000", leads: "500", appointments: "150", sales: "25" });
    expect(values(r)).toMatchObject({ cpl: "100.00", cpa: "333.33", cps: "2000.00", cpv: "unavailable" });
    expect(r.outputs.cpa).toMatchObject({ exact: "1000/3" });
  });
  it("unknown tools, exponent strings, negative and fractional counts are invalid", () => {
    expect(runTool("DROP", {}).status).toBe("invalid");
    expect(funnelCosts({ spend: "5e4", leads: "500" }).status).toBe("invalid");
    expect(funnelCosts({ spend: "100", leads: "-5" }).status).toBe("invalid");
    expect(funnelCosts({ spend: "100", leads: "2.5" }).status).toBe("invalid");
    expect(funnelCosts({ spend: Number.POSITIVE_INFINITY, leads: "1" }).status).toBe("invalid");
  });
  it("every result carries its tool, version, inputs and assumptions", () => {
    const r = runTool("TWS-DT-092", { revenue_per_customer: "12000", preacquisition_margin: "0.35", residual_margin: "0.2", other_acquisition_cost: "300" });
    expect(r.tool).toBe("TWS-DT-092");
    expect(r.version).toMatch(/^calc-/);
    expect(r.inputs.revenue_per_customer).toBe("12000");
    expect(r.assumptions.length).toBeGreaterThan(0);
  });
});
