"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { checkPublicUrl } from "@/audit/net";
import { isReportContent, reviseContent, type FindingEdit } from "@/audit/report";
import { requireStaff } from "@/lib/auth";

// Every rule is enforced again by the database functions these call. These
// actions only shape input and turn refusals into plain messages.

const CODE_MESSAGE: Record<string, string> = {
  "42501": "You don't have permission for that, or you started or edited this review yourself.",
  "22023": "That input isn't allowed. Check the address and the amounts.",
  "54000": "That's over the budget limit.",
  "P0002": "Not found. It may have been removed, or no budget is set for this workspace.",
  "40001": "The report changed since you opened it. Reload the page and try again.",
  "55000": "That step isn't possible in the review's current state.",
  "23505": "That already exists.",
};
const message = (code: string | undefined) => CODE_MESSAGE[code ?? ""] ?? "Something went wrong. Nothing was changed.";

function go(path: string, params: Record<string, string>): never {
  redirect(`${path}?${new URLSearchParams(params).toString()}`);
}

export async function startReview(form: FormData) {
  const tenant = String(form.get("tenant") ?? "");
  const p = z
    .object({
      tenant: z.uuid(),
      url: z.string().trim().min(4).max(2048),
      dollars: z.coerce.number().min(0.05).max(25),
      pages: z.coerce.number().int().min(1).max(10),
    })
    .safeParse(Object.fromEntries(form));
  if (!p.success) go("/app/reviews", { t: tenant, e: "Check the address, the budget ($0.05 to $25) and the page limit (1 to 10)." });
  const withScheme = /^https?:\/\//i.test(p.data.url) ? p.data.url : `https://${p.data.url}`;
  const checked = checkPublicUrl(withScheme);
  if (!checked.ok) go("/app/reviews", { t: tenant, e: `That address can't be reviewed: ${checked.reason}.` });

  const { supabase } = await requireStaff();
  const { data, error } = await supabase.rpc("start_audit", {
    p_tenant: p.data.tenant,
    p_url: checked.url.toString(),
    p_idempotency_key: `ui-${randomUUID()}`,
    p_budget_cents: Math.round(p.data.dollars * 100),
    p_max_pages: p.data.pages,
  });
  revalidatePath("/app/reviews");
  if (error) go("/app/reviews", { t: tenant, e: message(error.code) });
  go(`/app/reviews/${data as string}`, { t: tenant, msg: "Queued. The worker usually starts within a minute or two." });
}

export async function cancelReview(form: FormData) {
  const tenant = String(form.get("tenant") ?? "");
  const task = String(form.get("task") ?? "");
  const { supabase } = await requireStaff();
  const { error } = await supabase.rpc("cancel_task", { p_tenant: tenant, p_task: task });
  revalidatePath(`/app/reviews/${task}`);
  go(`/app/reviews/${task}`, error ? { t: tenant, e: message(error.code) } : { t: tenant, msg: "Cancel requested." });
}

export async function decideReview(form: FormData) {
  const tenant = String(form.get("tenant") ?? "");
  const task = String(form.get("task") ?? "");
  const p = z
    .object({
      tenant: z.uuid(),
      task: z.uuid(),
      version: z.coerce.number().int().min(1),
      decision: z.enum(["accept", "accept_partial", "reject", "request_revision"]),
      notes: z.string().max(4000).optional(),
    })
    .safeParse(Object.fromEntries(form));
  if (!p.success) go(`/app/reviews/${task}`, { t: tenant, e: "Choose a decision." });
  const { supabase } = await requireStaff();
  const { error } = await supabase.rpc("review_audit_report", {
    p_tenant: p.data.tenant,
    p_task: p.data.task,
    p_version: p.data.version,
    p_decision: p.data.decision,
    p_notes: p.data.notes?.trim() || null,
  });
  revalidatePath(`/app/reviews/${task}`);
  if (error) {
    const why = error.code === "22023" ? error.message : message(error.code); // database messages here are our own, plain sentences
    go(`/app/reviews/${task}`, { t: tenant, e: why });
  }
  go(`/app/reviews/${task}`, { t: tenant, msg: "Decision recorded." });
}

export async function reviseReview(form: FormData) {
  const tenant = String(form.get("tenant") ?? "");
  const task = String(form.get("task") ?? "");
  const base = Number(form.get("version"));
  const note = String(form.get("note") ?? "");
  const ids = form.getAll("finding").map(String).filter((x) => /^F-\d{2}$/.test(x));
  const edits: FindingEdit[] = ids.map((id) => ({
    id,
    claim: String(form.get(`claim-${id}`) ?? ""),
    remove: form.get(`remove-${id}`) === "on",
  }));

  const { supabase } = await requireStaff();
  const { data: row } = await supabase
    .from("audit_reports")
    .select("version, outcome, content")
    .eq("tenant_id", tenant)
    .eq("task_id", task)
    .eq("version", base)
    .maybeSingle();
  if (!row || !isReportContent(row.content)) go(`/app/reviews/${task}`, { t: tenant, e: "That version could not be loaded. Reload and try again." });
  const revised = reviseContent(row.content, edits, note, base + 1);
  if (!revised.ok) go(`/app/reviews/${task}`, { t: tenant, e: revised.problems.join(" ") });

  const { error } = await supabase.rpc("revise_audit_report", {
    p_tenant: tenant,
    p_task: task,
    p_base_version: base,
    p_outcome: row.outcome,
    p_content: revised.content,
    p_change_note: note.trim(),
  });
  revalidatePath(`/app/reviews/${task}`);
  if (error) go(`/app/reviews/${task}`, { t: tenant, e: message(error.code) });
  go(`/app/reviews/${task}`, { t: tenant, msg: `Saved as version ${base + 1}. It goes back to review; any earlier approval no longer applies.` });
}

export async function setBudget(form: FormData) {
  const tenant = String(form.get("tenant") ?? "");
  const p = z
    .object({ tenant: z.uuid(), monthly: z.coerce.number().min(0).max(500), perReview: z.coerce.number().min(0).max(25) })
    .safeParse(Object.fromEntries(form));
  if (!p.success) go("/app/reviews", { t: tenant, e: "Monthly limit must be $0 to $500 and the per-review limit $0 to $25." });
  if (p.data.perReview > p.data.monthly) go("/app/reviews", { t: tenant, e: "The per-review limit can't be more than the monthly limit." });
  const { supabase } = await requireStaff();
  const { error } = await supabase.rpc("set_budget", {
    p_tenant: p.data.tenant,
    p_monthly_cents: Math.round(p.data.monthly * 100),
    p_per_task_cents: Math.round(p.data.perReview * 100),
  });
  revalidatePath("/app/reviews");
  go("/app/reviews", error ? { t: tenant, e: message(error.code) } : { t: tenant, msg: "Budget saved." });
}
