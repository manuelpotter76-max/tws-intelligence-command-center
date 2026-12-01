import { redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase/server";
import { signOut } from "@/app/app/actions";
import { verifyTotp } from "./actions";

const errors: Record<string, string> = {
  code: "That code didn't work. Codes change every 30 seconds; try the current one.",
};

export default async function Mfa({ searchParams }: { searchParams: Promise<{ e?: string }> }) {
  const { e } = await searchParams;
  const supabase = await supabaseServer();
  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) redirect("/login");

  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal?.currentLevel === "aal2") redirect("/app");

  const { data: factors } = await supabase.auth.mfa.listFactors();
  const verified = factors?.totp?.[0];

  let enroll: { factorId: string; qr: string; secret: string } | null = null;
  if (!verified) {
    // Clear abandoned setups so only one pending authenticator exists.
    for (const f of factors?.all ?? []) {
      if (f.factor_type === "totp" && f.status !== "verified") await supabase.auth.mfa.unenroll({ factorId: f.id });
    }
    const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: "Authenticator app" });
    if (error || !data) throw new Error("Could not start authenticator setup");
    enroll = { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
  }

  return (
    <main className="center">
      <h1>{enroll ? "Set up two-step sign-in" : "Two-step sign-in"}</h1>
      <p className="muted">Signed in as {userData.user.email}</p>
      <form action={verifyTotp} className="panel stack">
        {enroll ? (
          <>
            <p>Scan this with an authenticator app (Google Authenticator, 1Password, Authy), then enter the 6-digit code.</p>
            {/* eslint-disable-next-line @next/next/no-img-element -- data: URL from Supabase */}
            <img src={enroll.qr} alt="QR code for your authenticator app" width={180} height={180} style={{ background: "#fff", borderRadius: 8, padding: 8 }} />
            <p className="muted">
              Can&apos;t scan? Enter this key: <code>{enroll.secret}</code>
            </p>
            <input type="hidden" name="factorId" value={enroll.factorId} />
          </>
        ) : (
          <>
            <p>Enter the 6-digit code from your authenticator app.</p>
            <input type="hidden" name="factorId" value={verified!.id} />
          </>
        )}
        <div>
          <label htmlFor="code">6-digit code</label>
          <input id="code" name="code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" required />
        </div>
        <button type="submit">Verify</button>
        {e && errors[e] && (
          <p className="error" role="alert">
            {errors[e]}
          </p>
        )}
      </form>
      <form action={signOut} style={{ marginTop: 12 }}>
        <button className="secondary" type="submit">
          Sign out
        </button>
      </form>
    </main>
  );
}
