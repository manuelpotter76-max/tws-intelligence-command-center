// Vercel Cron calls this about once a minute (see vercel.json). All logic and
// all checks live in src/worker/tick.ts, which is copied to lib/ at build time.
import { tick } from "../lib/worker/tick";

export async function GET(request: Request): Promise<Response> {
  const r = await tick(request.headers.get("authorization"), process.env);
  return Response.json(r.body, { status: r.http, headers: { "cache-control": "no-store" } });
}
