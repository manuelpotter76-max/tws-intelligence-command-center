import { sendSignInLink } from "./actions";

const messages: Record<string, { text: string; kind: "error" | "notice" }> = {
  sent: { text: "Check your email for a sign-in link. It works once and expires soon.", kind: "notice" },
  link: { text: "That sign-in link is invalid or expired. Request a new one.", kind: "error" },
  email: { text: "Enter a valid email address.", kind: "error" },
};

export default async function Login({ searchParams }: { searchParams: Promise<{ e?: string; s?: string }> }) {
  const { e, s } = await searchParams;
  const msg = messages[e ?? s ?? ""];
  return (
    <main className="center">
      <h1>TWS Intelligence Command Center</h1>
      <p className="muted">Internal staff workspace. Access is by invitation only.</p>
      <form action={sendSignInLink} className="panel stack">
        <div>
          <label htmlFor="email">Work email</label>
          <input id="email" name="email" type="email" autoComplete="email" required />
        </div>
        <button type="submit">Email me a sign-in link</button>
        {msg && (
          <p className={msg.kind} role="status">
            {msg.text}
          </p>
        )}
      </form>
    </main>
  );
}
