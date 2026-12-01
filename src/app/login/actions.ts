"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { supabaseServer } from "@/lib/supabase/server";

export async function sendSignInLink(form: FormData) {
  const parsed = z.email().safeParse(String(form.get("email") ?? "").trim());
  if (!parsed.success) redirect("/login?e=email");

  const h = await headers();
  const origin = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`;
  const supabase = await supabaseServer();
  // shouldCreateUser: false = invitation only. Unknown emails get no account.
  await supabase.auth.signInWithOtp({
    email: parsed.data,
    options: { shouldCreateUser: false, emailRedirectTo: `${origin}/auth/callback` },
  });
  // Same response whether or not the email has an account, so the page
  // can't be used to discover who has access.
  redirect("/login?s=sent");
}
