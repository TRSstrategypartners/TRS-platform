#!/usr/bin/env bash
# ============================================================================
# TRS — check that a dump is complete before trusting it
# ============================================================================
# Usage: bash backup/scripts/verify-dump.sh [dir]
# Fails (exit 1) if the dump looks truncated, empty, or is missing objects
# the TRS system must have.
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

OUT="${1:-backup/out}"
fail=0

check() { # name, condition-already-evaluated
  if [ "$2" -eq 0 ]; then
    echo "  ok    $1"
  else
    echo "  FAIL  $1"
    fail=1
  fi
}

echo "== files present =="
for f in schema.sql data.sql manifest.txt; do
  [ -s "$OUT/$f" ]; check "$f is non-empty" $?
done

echo
echo "== schema contains the system =="
grep -qi "create table public.customers"   "$OUT/schema.sql"; check "customers table"   $?
grep -qi "create table public.action_kinds" "$OUT/schema.sql"; check "action_kinds (003)" $?
grep -qi "create table public.service_types" "$OUT/schema.sql"; check "service_types (004)" $?
grep -qi "row level security"              "$OUT/schema.sql"; check "RLS enabled"        $?
grep -qi "action_executions_guard"         "$OUT/schema.sql"; check "approval guard"     $?

echo
echo "== object counts in the dump =="
tables=$(grep -ci "^create table public\." "$OUT/schema.sql" || true)
policies=$(grep -ci "^create policy" "$OUT/schema.sql" || true)
echo "  tables:   $tables"
echo "  policies: $policies"
[ "$tables" -ge 40 ];   check "at least 40 tables" $?
[ "$policies" -ge 70 ]; check "at least 70 policies" $?

echo
echo "== data file is valid SQL, not truncated =="
tail -c 200 "$OUT/data.sql" | grep -qi "postgresql database dump complete"; check "data.sql ends with the completion marker" $?

echo
if [ "$fail" -ne 0 ]; then
  echo "VERIFY FAILED — do not trust this backup."
  exit 1
fi
echo "VERIFY OK — dump looks complete."