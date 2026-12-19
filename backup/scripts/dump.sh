#!/usr/bin/env bash
# ============================================================================
# TRS — dump the database to plain, inspectable SQL files
# ============================================================================
# Usage:  DB_URL='postgresql://...' bash backup/scripts/dump.sh
# Restricted staging: schema.sql, data.sql, manifest.txt and optional services.sql
#
# Design notes:
#   * Plain SQL, not a binary custom dump — a backup you cannot read is a
#     backup you cannot trust. Anyone can open these files and check them.
#   * Public/app data except notification secrets; private definitions and
#     only the optional 028 register. Keep SQL and manifest off the console.
set +x
umask 077
trap 'echo "Backup failed; database diagnostics withheld." >&2' ERR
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

# Check the pair against the same schema dump used for recovery.
quiet_dump() { command pg_dump "$@" >/dev/null 2>&1; }
echo "== schema =="
quiet_dump "$DB_URL" \
  --schema-only \
  --schema=public --schema=app --schema=trs_private \
  --no-owner --no-privileges --no-comments \
  --file="$OUT/schema.sql"

echo "== data =="
quiet_dump "$DB_URL" \
  --exclude-table-data=public.notification_secrets \
  --data-only \
  --schema=public --schema=app \
  --no-owner --no-privileges \
  --column-inserts --rows-per-insert=500 \
  --file="$OUT/data.sql"

files=(schema.sql data.sql)
mode=$(psql -XqAt -v ON_ERROR_STOP=1 "$DB_URL" -c "
 select case when count(*)=0 then 'absent'
             when count(*)=2 and bool_and(c.relkind='r' and not c.relispartition) then 'pair'
             else 'invalid' end
 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
 where n.nspname='trs_private' and c.relname in ('services','service_refs');" 2>/dev/null)
case "$mode" in
  absent) ! grep -Eq '^CREATE TABLE trs_private\.(services|service_refs) ' "$OUT/schema.sql" || exit 1 ;;
  pair)
    for name in services service_refs; do
      grep -Fqx "CREATE TABLE trs_private.$name (" "$OUT/schema.sql"
    done
    psql -XqAt -v ON_ERROR_STOP=1 "$DB_URL" -f backup/sql/services.sql > "$OUT/services.sql" 2>/dev/null
    files+=(services.sql) ;;
  *) echo 'Invalid register schema; backup stopped.'; exit 1 ;;
esac

# ---- manifest: what was captured, provable after the fact -------------------
{
  echo "TRS database backup"
  echo "taken_at_utc: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "source: withheld"
  echo "pg_dump: $(pg_dump --version | head -1)"
  echo ""
  echo "register: $mode"
  echo "sizes_bytes:"
  echo "  schema.sql: $(wc -c < "$OUT/schema.sql")"
  echo "  data.sql:   $(wc -c < "$OUT/data.sql")"
  if [[ $mode == pair ]]; then echo "  services.sql: $(wc -c < "$OUT/services.sql")"; fi
  echo ""
  echo "sha256:"
  ( cd "$OUT" && sha256sum "${files[@]}" | sed 's/^/  /' )
  echo ""
  echo "row_counts:"
  # one query, so the counts are a consistent snapshot of each other
  psql -X -v ON_ERROR_STOP=1 "$DB_URL" 2>/dev/null -At -F'|' -c "
    select table_name, (xpath('/row/n/text()',
             query_to_xml(format('select count(*) as n from public.%I', table_name),
                          false, true, '')))[1]::text
    from information_schema.tables
    where table_schema='public' and table_name <> 'notification_secrets' and table_type='BASE TABLE'
    order by table_name;" | sed 's/^/  /'
} > "$OUT/manifest.txt"

echo "Dump written."
