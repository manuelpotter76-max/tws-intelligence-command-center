"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireStaff } from "@/lib/auth";

// All authorization happens in the database: each function checks owner + MFA
// in an internal workspace. These actions only validate shape.

const NAMESPACES = [
  "provisional_doctrine",
  "proposed_experiment",
  "provisional_research",
  "provisional_framework",
  "reference",
] as const;

function back(tenant: string, key: "ok" | "e", value: string): never {
  redirect(`/app/knowledge?t=${encodeURIComponent(tenant)}&${key}=${encodeURIComponent(value)}`);
}

const errorKey = (code?: string) =>
  code === "42501" ? "denied" : code === "55000" ? "badstate" : code === "22023" ? "invalid" : code === "P0002" ? "notfound" : "failed";

export async function activateSnapshot(form: FormData) {
  const p = z.object({ tenant: z.uuid(), snapshot: z.uuid() }).safeParse(Object.fromEntries(form));
  if (!p.success) back(String(form.get("tenant") ?? ""), "e", "invalid");
  const { supabase } = await requireStaff();
  const { error } = await supabase.rpc("activate_knowledge_snapshot", { p_tenant: p.data.tenant, p_snapshot: p.data.snapshot });
  revalidatePath("/app/knowledge");
  if (error) back(p.data.tenant, "e", errorKey(error.code));
  back(p.data.tenant, "ok", "activated");
}

export async function revokeSnapshot(form: FormData) {
  const p = z
    .object({ tenant: z.uuid(), snapshot: z.uuid(), reason: z.string().trim().min(3).max(300) })
    .safeParse(Object.fromEntries(form));
  if (!p.success) back(String(form.get("tenant") ?? ""), "e", "reason");
  const { supabase } = await requireStaff();
  const { error } = await supabase.rpc("revoke_knowledge_snapshot", {
    p_tenant: p.data.tenant,
    p_snapshot: p.data.snapshot,
    p_reason: p.data.reason,
  });
  revalidatePath("/app/knowledge");
  if (error) back(p.data.tenant, "e", errorKey(error.code));
  back(p.data.tenant, "ok", "revoked");
}

export async function grantKnowledge(form: FormData) {
  const p = z
    .object({
      tenant: z.uuid(),
      target: z.uuid(),
      role: z.enum(["owner", "analyst", "reviewer", "knowledge_steward", "scoped_admin"]),
      purpose: z.string().regex(/^[a-z0-9_]{3,40}$/),
      namespaces: z.array(z.enum(NAMESPACES)).min(1),
      expires: z.string().optional(),
    })
    .safeParse({
      tenant: form.get("tenant"),
      target: form.get("target"),
      role: form.get("role"),
      purpose: String(form.get("purpose") ?? "").trim(),
      namespaces: form.getAll("namespaces"),
      expires: String(form.get("expires") ?? "") || undefined,
    });
  if (!p.success) back(String(form.get("tenant") ?? ""), "e", "invalid");
  const expires = p.data.expires ? new Date(`${p.data.expires}T23:59:59Z`) : null;
  if (expires && Number.isNaN(expires.getTime())) back(p.data.tenant, "e", "invalid");
  const { supabase } = await requireStaff();
  const { error } = await supabase.rpc("grant_knowledge", {
    p_admin_tenant: p.data.tenant,
    p_tenant: p.data.target,
    p_role: p.data.role,
    p_purpose: p.data.purpose,
    p_namespaces: p.data.namespaces,
    p_expires_at: expires?.toISOString() ?? null,
  });
  revalidatePath("/app/knowledge");
  if (error) back(p.data.tenant, "e", errorKey(error.code));
  back(p.data.tenant, "ok", "granted");
}

export async function revokeGrant(form: FormData) {
  const p = z.object({ tenant: z.uuid(), grant: z.uuid() }).safeParse(Object.fromEntries(form));
  if (!p.success) back(String(form.get("tenant") ?? ""), "e", "invalid");
  const { supabase } = await requireStaff();
  const { error } = await supabase.rpc("revoke_knowledge_grant", { p_admin_tenant: p.data.tenant, p_grant: p.data.grant });
  revalidatePath("/app/knowledge");
  if (error) back(p.data.tenant, "e", errorKey(error.code));
  back(p.data.tenant, "ok", "grantrevoked");
}
