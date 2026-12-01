"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireStaff } from "@/lib/auth";
import { supabaseServer } from "@/lib/supabase/server";

export async function signOut() {
  const supabase = await supabaseServer();
  await supabase.auth.signOut();
  redirect("/login");
}

const ROLES = ["owner", "analyst", "reviewer", "knowledge_steward", "scoped_admin"] as const;

function back(tenant: string, key: "ok" | "e", value: string): never {
  redirect(`/app/members?t=${encodeURIComponent(tenant)}&${key}=${encodeURIComponent(value)}`);
}

/** All authorization happens in the database (invite_member checks owner + MFA). */
export async function inviteMember(form: FormData) {
  const parsed = z
    .object({ tenant: z.uuid(), email: z.email(), role: z.enum(ROLES) })
    .safeParse({ tenant: form.get("tenant"), email: String(form.get("email") ?? "").trim(), role: form.get("role") });
  if (!parsed.success) back(String(form.get("tenant") ?? ""), "e", "invalid");

  const { supabase } = await requireStaff();
  const { error } = await supabase.rpc("invite_member", {
    p_tenant: parsed.data.tenant,
    p_email: parsed.data.email,
    p_role: parsed.data.role,
  });
  revalidatePath("/app/members");
  if (error) back(parsed.data.tenant, "e", error.code === "P0002" ? "noaccount" : error.code === "42501" ? "denied" : "failed");
  back(parsed.data.tenant, "ok", "invited");
}

export async function setMemberStatus(form: FormData) {
  const parsed = z
    .object({ tenant: z.uuid(), user: z.uuid(), status: z.enum(["active", "revoked"]) })
    .safeParse({ tenant: form.get("tenant"), user: form.get("user"), status: form.get("status") });
  if (!parsed.success) back(String(form.get("tenant") ?? ""), "e", "invalid");

  const { supabase } = await requireStaff();
  const { error } = await supabase.rpc("set_member_status", {
    p_tenant: parsed.data.tenant,
    p_user: parsed.data.user,
    p_status: parsed.data.status,
  });
  revalidatePath("/app/members");
  if (error) back(parsed.data.tenant, "e", error.code === "42501" ? "denied" : "failed");
  back(parsed.data.tenant, "ok", parsed.data.status === "revoked" ? "revoked" : "restored");
}
