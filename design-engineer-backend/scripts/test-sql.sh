#!/usr/bin/env bash
# Runs the SQL scenario suites against a throwaway database.
#   DATABASE_URL=postgres://postgres@localhost:5432/postgres scripts/test-sql.sh
# The database is dropped and recreated: never point this at Supabase.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?Set DATABASE_URL to a disposable local Postgres}"
case "$DATABASE_URL" in *supabase.co*) echo "Refusing to run against Supabase" >&2; exit 2;; esac
DB=design_engineer_sql_test
ADMIN_URL="$DATABASE_URL"
psql "$ADMIN_URL" -qX -c "drop database if exists $DB" -c "create database $DB" >/dev/null
TEST_URL="$(printf %s "$ADMIN_URL" | sed -E "s#^([^?]*/)[^/?]*(\?.*)?\$#\1$DB\2#")"
run(){ psql "$TEST_URL" -qX -v ON_ERROR_STOP=1 "$@"; }
run -f tests/sql/supabase_stub.sql >/dev/null
PGOPTIONS="-c client_min_messages=warning" run -f supabase/schema.sql >/dev/null
for f in tests/sql/*_scenarios.sql; do
  echo "== $f"
  run -f "$f" 2>&1 | grep -E "ok - |FAILED|ERROR" || true
  run -f "$f" >/dev/null 2>&1 || { echo "FAILED: $f"; run -f "$f" 2>&1 | tail -5; exit 1; }
done
echo "All SQL scenario suites passed."
