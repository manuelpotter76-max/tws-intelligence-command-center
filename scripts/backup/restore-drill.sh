#!/usr/bin/env bash
# Restores a backup into a THROWAWAY Postgres and proves it matches.
# Usage: TARGET_DB_URL=postgres://...localhost... scripts/backup/restore-drill.sh <backup-dir>
# Real restores into Supabase follow docs/runbook.md, not this script.
set -euo pipefail
: "${TARGET_DB_URL:?TARGET_DB_URL is required}"
IN="${1:-backup-out}"

case "$TARGET_DB_URL" in
  *supabase.co*|*supabase.com*|*pooler*)
    echo "Refusing: the drill only restores into a throwaway local database." >&2; exit 1 ;;
esac
IN="$(cd "$IN" && pwd)"
WORK="$(mktemp -d)"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

echo "1/5 Checking file integrity"
(cd "$IN" && sha256sum -c SHA256SUMS)

echo "2/5 Preparing empty database (local Supabase shim + worker role)"
psql "$TARGET_DB_URL" -v ON_ERROR_STOP=1 -q -f "$ROOT/supabase/test-shim/supabase_shim.sql"
psql "$TARGET_DB_URL" -v ON_ERROR_STOP=1 -q -c \
  "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'app_worker') then create role app_worker nologin noinherit; end if; if not exists (select 1 from pg_roles where rolname = 'knowledge_importer') then create role knowledge_importer nologin noinherit; end if; end \$\$;"
psql "$TARGET_DB_URL" -v ON_ERROR_STOP=1 -q \
  -c "\copy auth.users (id, email) from '$IN/auth_users.csv' with csv"

echo "3/5 Restoring"
# Supabase-only roles in grants (e.g. supabase_admin) do not exist here; those
# lines fail harmlessly. Every other error is printed and the checks below decide.
set +e
pg_restore --no-owner --dbname "$TARGET_DB_URL" "$IN/app.dump" 2> "$WORK/restore-errors.log"
set -e
unexpected=$(grep 'ERROR:' "$WORK/restore-errors.log" | grep -v -E 'role "[a-z_]+" does not exist|schema "public" already exists' || true)
if [ -n "$unexpected" ]; then
  echo "Unexpected restore errors:"; echo "$unexpected"; exit 1
fi
echo "Restore finished ($(grep -c 'ERROR:' "$WORK/restore-errors.log" || true) expected Supabase-only grant lines skipped)"

echo "4/5 Comparing row counts with the backup"
psql "$TARGET_DB_URL" -v ON_ERROR_STOP=1 -At -f "$ROOT/scripts/backup/row-counts.sql" > "$WORK/restored-counts.txt"
diff -u "$IN/row-counts.txt" "$WORK/restored-counts.txt"
cat "$WORK/restored-counts.txt"

echo "5/5 Checking security settings survived"
psql "$TARGET_DB_URL" -v ON_ERROR_STOP=1 -At <<'SQL' > "$WORK/security-check.txt"
select 'tables_without_rls ' || count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity and c.relname <> 'schema_migrations';
select 'policies ' || count(*) from pg_policies where schemaname = 'public';
select 'worker_functions ' || count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'worker';
select 'append_only_triggers ' || count(*) from pg_trigger where tgname in ('audit_events_append_only', 'usage_ledger_append_only', 'retrieval_runs_append_only',
  'import_batches_append_only', 'metric_events_append_only', 'metric_results_append_only', 'calculation_runs_append_only',
  'audit_pages_append_only', 'audit_reports_append_only', 'audit_reviews_append_only', 'audit_answers_append_only');
select 'knowledge_immutable_triggers ' || count(*) from pg_trigger where tgname in ('documents_immutable', 'entries_immutable', 'chunks_immutable', 'snapshots_lock');
select 'knowledge_rows ' || (select count(*) from knowledge.chunks) + (select count(*) from knowledge.entries);
select 'knowledge_pointer ' || coalesce((select snapshot_id::text from knowledge.active_pointer), 'none');
SQL
cat "$WORK/security-check.txt"
grep -q '^tables_without_rls 0$' "$WORK/security-check.txt" || { echo "FAIL: a table lost row level security"; exit 1; }
grep -q '^policies 0$' "$WORK/security-check.txt" && { echo "FAIL: no policies restored"; exit 1; }
grep -q '^worker_functions 0$' "$WORK/security-check.txt" && { echo "FAIL: worker functions missing"; exit 1; }
grep -q '^append_only_triggers 11$' "$WORK/security-check.txt" || { echo "FAIL: append-only protection missing"; exit 1; }
grep -q '^knowledge_immutable_triggers 4$' "$WORK/security-check.txt" || { echo "FAIL: knowledge immutability missing"; exit 1; }
echo "RESTORE DRILL PASSED"
