#!/usr/bin/env bash
# Logical backup of the Command Center database (app schemas + auth user ids/emails).
# Usage: SOURCE_DB_URL=... EXPECT_REF=qsrhjmutyhxjhejvcgqj scripts/backup/dump.sh <out-dir>
# Needs pg_dump/psql at least as new as the server (Postgres 17).
set -euo pipefail
: "${SOURCE_DB_URL:?SOURCE_DB_URL is required}"
OUT="${1:-backup-out}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

case "$SOURCE_DB_URL" in
  *upiviyzekrvwkwsdrunj*) echo "Refusing: that is the TampaWebsiteServices.com database." >&2; exit 1 ;;
esac
if [ -n "${EXPECT_REF:-}" ]; then
  case "$SOURCE_DB_URL" in
    *"$EXPECT_REF"*) ;;
    *) echo "Refusing: connection string is not for project $EXPECT_REF." >&2; exit 1 ;;
  esac
fi

mkdir -p "$OUT"
pg_dump "$SOURCE_DB_URL" --format=custom --no-owner \
  --schema=public --schema=private --schema=worker --schema=knowledge \
  --file "$OUT/app.dump"
psql "$SOURCE_DB_URL" -v ON_ERROR_STOP=1 -q \
  -c "\copy (select id, email from auth.users order by id) to '$OUT/auth_users.csv' with csv"
psql "$SOURCE_DB_URL" -v ON_ERROR_STOP=1 -At -f "$ROOT/scripts/backup/row-counts.sql" > "$OUT/row-counts.txt"
date -u +%Y-%m-%dT%H:%M:%SZ > "$OUT/taken-at.txt"
(cd "$OUT" && sha256sum app.dump auth_users.csv row-counts.txt taken-at.txt > SHA256SUMS)
echo "Backup written to $OUT:"
cat "$OUT/row-counts.txt"
