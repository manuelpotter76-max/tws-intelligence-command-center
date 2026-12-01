"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { supabaseServer } from "@/lib/supabase/server";

const input = z.object({ factorId: z.uuid(), code: z.string().regex(/^\d{6}$/) });

export async function verifyTotp(form: FormData) {
  const parsed = input.safeParse({ factorId: form.get("factorId"), code: form.get("code") });
  if (!parsed.success) redirect("/mfa?e=code");

  const supabase = await supabaseServer();
  const { error } = await supabase.auth.mfa.challengeAndVerify(parsed.data);
  if (error) redirect("/mfa?e=code");
  redirect("/app");
}
