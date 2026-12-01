// Applies SQL migrations in filename order to DATABASE_URL.
// Usage: node scripts/migrate.mjs [--with-test-shim]
// The test shim recreates Supabase's auth schema and roles for local tests.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
if (url.includes("upiviyzekrvwkwsdrunj")) {
  console.error("Refusing to run against the TampaWebsiteServices.com database.");
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  if (process.argv.includes("--with-test-shim")) {
    await client.query(await readFile("supabase/test-shim/supabase_shim.sql", "utf8"));
    console.log("applied test shim");
  }
  await client.query(
    "create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())",
  );
  await client.query("revoke all on public.schema_migrations from anon, authenticated");

  const dir = "supabase/migrations";
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    const done = await client.query("select 1 from public.schema_migrations where name = $1", [file]);
    if (done.rowCount) continue;
    const sql = await readFile(join(dir, file), "utf8");
    await client.query("begin");
    try {
      await client.query(sql);
      await client.query("insert into public.schema_migrations (name) values ($1)", [file]);
      await client.query("commit");
      console.log("applied", file);
    } catch (err) {
      await client.query("rollback");
      throw err;
    }
  }
} finally {
  await client.end();
}
