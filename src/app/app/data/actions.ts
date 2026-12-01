"use server";

import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireStaff } from "@/lib/auth";

const COLUMNS = ["event_id", "metric", "cohort", "occurred_on", "value", "is_test"] as const;

function back(tenant: string, params: Record<string, string>): never {
  const q = new URLSearchParams({ t: tenant, ...params });
  redirect(`/app/data?${q.toString()}`);
}

/** Parses simple CSV (no quoted commas needed for these columns). The database does all validation. */
function parseCsv(text: string): { rows: Record<string, string>[]; error?: string } {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return { rows: [], error: "Paste a header line and at least one row." };
  const header = lines[0]!.split(",").map((h) => h.trim().toLowerCase());
  for (const required of COLUMNS.slice(0, 5)) {
    if (!header.includes(required)) return { rows: [], error: `Missing column: ${required}` };
  }
  if (lines.length - 1 > 5000) return { rows: [], error: "At most 5,000 rows per batch." };
  const rows = lines.slice(1).map((line) => {
    const cells = line.split(",").map((c) => c.trim());
    const row: Record<string, string> = {};
    header.forEach((h, i) => {
      if ((COLUMNS as readonly string[]).includes(h)) row[h] = cells[i] ?? "";
    });
    return row;
  });
  return { rows };
}

export async function importBatch(form: FormData) {
  const tenant = String(form.get("tenant") ?? "");
  const p = z
    .object({
      tenant: z.uuid(),
      label: z.string().trim().min(3).max(120),
      cohort: z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,60}$/),
      start: z.iso.date(),
      end: z.iso.date(),
      csv: z.string().min(1).max(500_000),
      synthetic: z.literal("on"),
    })
    .safeParse(Object.fromEntries(form));
  if (!p.success) back(tenant, { e: "form" });
  const parsed = parseCsv(p.data.csv);
  if (parsed.error) back(tenant, { e: "csv", msg: parsed.error });

  const { supabase } = await requireStaff();
  const { data, error } = await supabase.rpc("import_synthetic_batch", {
    p_tenant: p.data.tenant,
    p_label: p.data.label,
    p_cohort: p.data.cohort,
    p_start: p.data.start,
    p_end: p.data.end,
    p_sha256: createHash("sha256").update(p.data.csv).digest("hex"),
    p_rows: parsed.rows,
  });
  revalidatePath("/app/data");
  if (error) back(tenant, { e: error.code === "42501" ? "denied" : error.code === "22023" ? "form" : "failed" });
  back(tenant, { batch: (data as { batch_id: string }).batch_id });
}
