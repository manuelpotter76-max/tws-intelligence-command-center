"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { inputsFromForm, specFor } from "@/calc/fields";
import { runTool } from "@/calc/tools";
import { requireStaff } from "@/lib/auth";

function back(tenant: string, params: Record<string, string>): never {
  redirect(`/app/calculators?${new URLSearchParams({ t: tenant, ...params }).toString()}`);
}

/**
 * Runs a calculator with the pure, versioned calculator code and records the
 * run. Inputs left blank that have a matching metric are filled from the
 * chosen batch's totals, and the lineage records exactly which ones.
 */
export async function runCalculator(form: FormData) {
  const tenant = String(form.get("tenant") ?? "");
  const p = z
    .object({ tenant: z.uuid(), tool: z.string().max(40), batch: z.union([z.uuid(), z.literal("")]).optional() })
    .safeParse({ tenant, tool: form.get("tool"), batch: form.get("batch") ?? "" });
  const spec = p.success ? specFor(p.data.tool) : undefined;
  if (!p.success || !spec) back(tenant, { e: "form" });

  const { supabase } = await requireStaff();
  const inputs = inputsFromForm(spec, (n) => {
    const v = form.get(n);
    return typeof v === "string" ? v : null;
  });

  const lineage: Record<string, string> = {};
  const batch = p.data.batch || null;
  if (batch) {
    const { data: totals } = await supabase.from("metric_results").select("metric, total::text").eq("tenant_id", tenant).eq("batch_id", batch);
    const byMetric = new Map((totals ?? []).map((t: { metric: string; total: string }) => [t.metric, t.total]));
    for (const f of spec.fields) {
      if (f.metric && inputs[f.name] === undefined && byMetric.has(f.metric)) {
        inputs[f.name] = byMetric.get(f.metric);
        lineage[f.name] = f.metric;
      }
    }
  }

  const result = runTool(spec.id, inputs);
  const { data, error } = await supabase.rpc("record_calculation_run", {
    p_tenant: tenant,
    p_tool: result.tool,
    p_version: result.version,
    p_status: result.status,
    p_inputs: result.inputs,
    p_outputs: { outputs: result.outputs, errors: result.errors, assumptions: result.assumptions },
    p_warnings: result.warnings,
    p_blocks: result.blocks,
    p_batch: batch,
    p_lineage: lineage,
  });
  revalidatePath("/app/calculators");
  if (error) back(tenant, { tool: spec.id, e: error.code === "42501" ? "denied" : error.code === "P0002" ? "batch" : "failed" });
  back(tenant, { tool: spec.id, run: data as string });
}
