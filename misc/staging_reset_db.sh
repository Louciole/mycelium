#!/usr/bin/env bash
# Puts staging back to a known state: both databases dropped and recreated, schemas,
# demo data (the `test` account included), service restarted. Used by the deploy and
# by the e2e job (before the run, so a cancelled run leaves nothing behind, and after).
#   misc/staging_reset_db.sh            with the demo data
#   misc/staging_reset_db.sh --empty    schemas only (the e2e suite creates its own accounts)
# Uploaded files (static/attachments, uploads_tmp) are cleared with the databases.
#
# Everything runs as the staging role (no sudo on psql): see staging_env.sh.
set -euo pipefail
source "$(dirname "$0")/staging_env.sh"

EMPTY=(); [ "${1:-}" = "--empty" ] && EMPTY=(--empty)

cd "$APP_DIR"
source venv/bin/activate

# before anything is stopped or dropped: the config must point at staging databases
check_staging_ini_dbs

# stopping frees the DB connections before the drop
echo ">> stopping $SERVICE"
$SYSTEMCTL stop "$SERVICE"

# Uploaded files belong to the databases about to be dropped: they go with them.
rm -rf "$APP_DIR/uploads_tmp"
find "$APP_DIR/static/attachments" -mindepth 1 -delete 2>/dev/null || true

# Both databases dropped and recreated as the staging role, tables, demo data (db/demo_*.sql):
# vesta >= 1.3.5, which refuses unless staging.ini has [DB] ALLOW_REBUILD = true.
echo ">> rebuilding the databases"
cp "$STAGING_INI" "$APP_DIR/server.ini"
vesta db rebuild "${EMPTY[@]}"

echo ">> starting $SERVICE"
$SYSTEMCTL start "$SERVICE"
