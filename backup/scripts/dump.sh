#!/usr/bin/env bash
# ============================================================================
# TRS — dump the database to plain, inspectable SQL files
# ============================================================================
# Usage:  DB_URL='postgresql://...' bash backup/scripts/dump.sh
# Output: backup/out/schema.sql, backup/out/data.sql, backup/out/manifest.txt
#
# Design notes:
#   * Plain SQL, not a binary custom dump — a backup you cannot read is a
#     backup you cannot trust. Anyone can open these files and check them.
#   * Only public and app data; private definitions only. Supabase owns auth/storage; dumping those
#     produces a file that cannot be restored anywhere except the same project.
#   * The connection string is never echoed. It appears only in the manifest
#     as a redacted host, so a leaked log cannot leak the password.
# ============================================================================
set -euo pipefail

# ── use PostgreSQL 17 tools, not the 16 that Ubuntu ships ───────────────────
# Ubuntu 24.04 has postgresql-client-16 installed by default, and it sits
# earlier on PATH than the 17 client the workflow installs. pg_dump refuses to
# read a newer server, so a 16 client against this 17.12 database fails with
# "aborting because of server version mismatch". Put 17 first.
if [ -d /usr/lib/postgresql/17/bin ]; then
  export PATH="/usr/lib/postgresql/17/bin:$PATH"
fi

: "${DB_URL:?DB_URL is not set}"

# Transaction pooler (6543) cannot serve pg_dump. Fail with a clear message
# rather than a confusing timeout.
case "$DB_URL" in
  *:6543/*|*:6543\"*)
    echo "REFUSING: that is the transaction pooler (port 6543)."
    echo "pg_dump needs the session pooler on port 5432."
    exit 1
    ;;
esac

OUT="backup/out"
mkdir -p "$OUT"
rm -f "$OUT"/*.sql "$OUT"/manifest.txt

echo "== pg_dump version =="
pg_dump --version

echo "== schema =="
pg_dump "$DB_URL" \
  --schema-only \
  --schema=public --schema=app --schema=trs_private \
  --no-owner --no-privileges --no-comments \
  --file="$OUT/schema.sql"

echo "== data =="
pg_dump "$DB_URL" \
  --exclude-table-data=public.notification_secrets \
  --data-only \
  --schema=public --schema=app \
  --no-owner --no-privileges \
  --column-inserts --rows-per-insert=500 \
  --file="$OUT/data.sql"

# ---- manifest: what was captured, provable after the fact -------------------
{
  echo "TRS database backup"
  echo "taken_at_utc: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "source: withheld"
  echo "pg_dump: $(pg_dump --version | head -1)"
  echo ""
  echo "sizes_bytes:"
  echo "  schema.sql: $(wc -c < "$OUT/schema.sql")"
  echo "  data.sql:   $(wc -c < "$OUT/data.sql")"
  echo ""
  echo "sha256:"
  ( cd "$OUT" && sha256sum schema.sql data.sql | sed 's/^/  /' )
  echo ""
  echo "row_counts:"
  # one query, so the counts are a consistent snapshot of each other
  psql "$DB_URL" -At -F'|' -c "
    select table_name, (xpath('/row/n/text()',
             query_to_xml(format('select count(*) as n from public.%I', table_name),
                          false, true, '')))[1]::text
    from information_schema.tables
    where table_schema='public' and table_name <> 'notification_secrets' and table_type='BASE TABLE'
    order by table_name;" | sed 's/^/  /'
} > "$OUT/manifest.txt"

echo "== wrote =="
ls -lh "$OUT"
echo
cat "$OUT/manifest.txt"