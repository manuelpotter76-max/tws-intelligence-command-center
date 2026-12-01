import { redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase/server";

/** Signed-in user who has completed MFA (aal2), or a redirect. */
export async function requireStaff() {
  const supabase = await supabaseServer();
  // getUser() validates the token with Supabase; never trust the cookie alone.
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) redirect("/login");

  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal?.currentLevel !== "aal2") redirect("/mfa");

  return { supabase, user: data.user };
}

export type Tenant = { id: string; name: string; kind: "internal" | "client" };

/** Tenants the user can see (RLS-filtered), and the one selected by ?t=. */
export async function tenantsFor(supabase: Awaited<ReturnType<typeof supabaseServer>>, requested?: string) {
  const { data } = await supabase.from("tenants").select("id, name, kind").order("name");
  const tenants = (data ?? []) as Tenant[];
  const current = tenants.find((t) => t.id === requested) ?? tenants[0] ?? null;
  return { tenants, current };
}
