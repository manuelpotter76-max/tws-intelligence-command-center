import type { ReactNode } from "react";
import { requireStaff } from "@/lib/auth";
import { signOut } from "./actions";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const { user } = await requireStaff();
  return (
    <div className="shell">
      <nav className="side" aria-label="Main">
        <p style={{ fontWeight: 600, margin: "0 8px 16px" }}>TWS Command Center</p>
        <a href="/app">Overview</a>
        <a href="/app/members">Members</a>
        <a href="/app/knowledge">Knowledge</a>
        <a href="/app/calculators">Calculators</a>
        <a href="/app/data">Data</a>
        <a href="/app/reviews">Website reviews</a>
        <a href="/app/audit">Activity log</a>
        <div style={{ marginTop: 24, padding: "0 8px" }}>
          <p className="muted" style={{ fontSize: 13, wordBreak: "break-all" }}>
            {user.email}
          </p>
          <form action={signOut}>
            <button className="secondary" type="submit">
              Sign out
            </button>
          </form>
        </div>
      </nav>
      <main className="main">{children}</main>
    </div>
  );
}
