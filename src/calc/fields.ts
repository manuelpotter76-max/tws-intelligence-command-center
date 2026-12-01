/**
 * Form metadata for each calculator, and which inputs can be filled from an
 * imported batch's totals (lineage: input field -> metric key).
 */
export type FieldKind = "money" | "count" | "rate" | "signed" | "bool" | "levels" | "stages";

export interface Field {
  name: string;
  label: string;
  kind: FieldKind;
  required?: boolean;
  metric?: string; // batch metric that can fill this field
}

export interface ToolSpec {
  id: string;
  title: string;
  source: string; // library ID for the citation
  fields: Field[];
}

export const TOOL_SPECS: ToolSpec[] = [
  {
    id: "7C/funnel-costs",
    title: "Cost per lead, appointment, visit and sale",
    source: "7C tool contract",
    fields: [
      { name: "spend", label: "Spend (USD)", kind: "money", required: true, metric: "media_spend" },
      { name: "leads", label: "Leads", kind: "count", metric: "leads" },
      { name: "appointments", label: "Appointments", kind: "count", metric: "appointments_booked" },
      { name: "visits", label: "Visits / held appointments", kind: "count", metric: "appointments_held" },
      { name: "sales", label: "Sales", kind: "count", metric: "sales" },
    ],
  },
  {
    id: "TWS-DT-003",
    title: "Business economics",
    source: "TWS-DT-003",
    fields: [
      { name: "revenue_per_customer", label: "Collected revenue per new customer (USD)", kind: "money", required: true },
      { name: "variable_cost", label: "Variable fulfillment cost per customer (USD)", kind: "money", required: true },
      { name: "reserved_contribution", label: "Reserved contribution for overhead/profit (USD)", kind: "money", required: true },
      { name: "acquisition_spend", label: "Acquisition spend (USD)", kind: "money", required: true, metric: "media_spend" },
      { name: "new_customers", label: "Attributable new customers", kind: "count", required: true, metric: "sales" },
      { name: "inquiries", label: "Unique inquiries", kind: "count", required: true, metric: "leads" },
      { name: "qualified_inquiries", label: "Qualified inquiries", kind: "count", metric: "qualified_leads" },
      { name: "booked_appointments", label: "Booked appointments", kind: "count", metric: "appointments_booked" },
      { name: "completed_appointments", label: "Completed appointments", kind: "count", metric: "appointments_held" },
      { name: "customers_from_completed", label: "New customers from completed appointments", kind: "count", metric: "sales" },
      { name: "cohort_matched", label: "Counts come from one matched cohort", kind: "bool" },
    ],
  },
  {
    id: "TWS-DT-016",
    title: "Delivery cost and resources",
    source: "TWS-DT-016",
    fields: [
      { name: "labor_hours", label: "Labor hours", kind: "money", required: true },
      { name: "loaded_rate", label: "Loaded hourly rate (USD)", kind: "money", required: true },
      { name: "direct_costs", label: "Direct nonlabor costs (USD)", kind: "money", required: true },
      { name: "net_revenue", label: "Net engagement revenue (USD)", kind: "money", required: true },
      { name: "target_margin", label: "Target delivery margin (0 to below 1)", kind: "rate" },
    ],
  },
  {
    id: "TWS-DT-036",
    title: "Pricing and contribution",
    source: "TWS-DT-036",
    fields: [
      { name: "net_revenue", label: "Net collected revenue P (USD)", kind: "money", required: true },
      { name: "delivery_cost", label: "Delivery cost D (USD)", kind: "money", required: true },
      { name: "acquisition_cost", label: "Acquisition cost A (USD)", kind: "money", required: true },
      { name: "other_fixed_cost", label: "Other fixed per-customer cost F (USD)", kind: "money", required: true },
      { name: "proportional_fee", label: "Proportional fee f (0 to 1)", kind: "rate", required: true },
      { name: "target_margin", label: "Target contribution margin m (0 to below 1)", kind: "rate" },
      { name: "discount", label: "Proposed discount d (0 to 1)", kind: "rate" },
    ],
  },
  {
    id: "TWS-DT-072",
    title: "Acquisition economics",
    source: "TWS-DT-072",
    fields: [
      { name: "media", label: "Media (USD)", kind: "money", required: true, metric: "media_spend" },
      { name: "production", label: "Production (USD)", kind: "money", required: true },
      { name: "labor_agency_systems", label: "Labor, agency, systems, sales (USD)", kind: "money", required: true },
      { name: "other_acquisition", label: "Other incremental acquisition cost (USD)", kind: "money", required: true, metric: "other_acquisition" },
      { name: "new_customers", label: "New realized customers", kind: "count", required: true, metric: "sales" },
      { name: "collected_revenue", label: "Collected revenue net of refunds (USD)", kind: "money", required: true, metric: "collected_revenue" },
      { name: "variable_fulfillment_cost", label: "Variable fulfillment cost (USD)", kind: "money", required: true, metric: "variable_cost" },
      { name: "other_nonacquisition_cost", label: "Other nonacquisition cost (USD)", kind: "money", required: true },
      { name: "desired_residual_per_customer", label: "Desired residual per customer (USD)", kind: "money" },
    ],
  },
  {
    id: "TWS-DT-072/spend-levels",
    title: "Tested spend levels",
    source: "TWS-DT-072",
    fields: [
      { name: "contribution_per_customer", label: "Contribution per customer (USD)", kind: "signed", required: true },
      { name: "capacity_customers", label: "Capacity (customers)", kind: "count" },
      { name: "levels", label: "Levels, one per line: spend, customers", kind: "levels", required: true },
    ],
  },
  {
    id: "TWS-DT-092",
    title: "KPI targets",
    source: "TWS-DT-092",
    fields: [
      { name: "revenue_per_customer", label: "Realized revenue per new customer V (USD)", kind: "money", required: true },
      { name: "preacquisition_margin", label: "Preacquisition contribution margin m", kind: "signed", required: true },
      { name: "residual_margin", label: "Required residual margin b", kind: "signed", required: true },
      { name: "other_acquisition_cost", label: "Other acquisition cost per customer C (USD)", kind: "money", required: true },
      { name: "buffer", label: "Operating buffer (0 to below 1)", kind: "rate" },
      { name: "stages", label: "Stages, one per line: name = probability", kind: "stages" },
    ],
  },
  {
    id: "TWS-DT-100",
    title: "Reverse growth plan",
    source: "TWS-DT-100",
    fields: [
      { name: "target_revenue", label: "Target realized revenue R (USD)", kind: "money", required: true },
      { name: "value_per_customer", label: "Realized value per customer V (USD)", kind: "money", required: true },
      { name: "lead_to_book", label: "Lead-to-book rate a", kind: "rate", required: true },
      { name: "book_to_held", label: "Book-to-held rate h", kind: "rate", required: true },
      { name: "held_to_realized", label: "Held-to-realized rate c", kind: "rate", required: true },
      { name: "media_cpl", label: "Expected media CPL p (USD)", kind: "money", required: true },
      { name: "contribution_margin", label: "Contribution margin m", kind: "signed", required: true },
      { name: "residual_margin", label: "Residual margin b", kind: "signed", required: true },
      { name: "other_acquisition_cost", label: "Other acquisition costs (USD)", kind: "money" },
      { name: "capacity_customers", label: "Capacity (customers)", kind: "count" },
    ],
  },
  {
    id: "TWS-DT-003/scenario",
    title: "Scenario grid (expected jobs)",
    source: "TWS-DT-003",
    fields: [
      { name: "incremental_qualified_leads", label: "Incremental qualified leads", kind: "money", required: true },
      { name: "booking_rate", label: "Booking rate", kind: "rate", required: true },
      { name: "completion_rate", label: "Completion rate", kind: "rate", required: true },
      { name: "close_rate", label: "Close rate", kind: "rate", required: true },
      { name: "capacity_limit", label: "Capacity limit (jobs)", kind: "money", required: true },
      { name: "contribution_per_customer", label: "Contribution per customer (USD)", kind: "signed", required: true },
      { name: "incremental_costs", label: "Incremental costs (USD)", kind: "money", required: true },
    ],
  },
];

export const specFor = (id: string) => TOOL_SPECS.find((t) => t.id === id);

/** Turns form text into calculator inputs. Free text stays a string; the calculator validates it. */
export function inputsFromForm(spec: ToolSpec, get: (name: string) => string | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of spec.fields) {
    const raw = (get(f.name) ?? "").trim();
    if (f.kind === "bool") {
      out[f.name] = raw === "on" || raw === "true";
    } else if (f.kind === "levels") {
      out[f.name] = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const [spend, customers] = l.split(/[,\s]+/);
          return { spend: spend ?? "", customers: customers ?? "" };
        });
    } else if (f.kind === "stages") {
      const stages: Record<string, string> = {};
      for (const line of raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        const [name, p] = line.split("=").map((s) => s.trim());
        if (name) stages[name] = p ?? "";
      }
      out[f.name] = stages;
    } else if (raw !== "") {
      out[f.name] = raw.replace(/[$,]/g, "");
    }
  }
  return out;
}
