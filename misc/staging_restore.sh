#!/usr/bin/env bash
# Puts staging in the state of a dump made by misc/staging_dump.sh (`vesta db restore`: both
# databases dropped and recreated from it, uploaded files put back), service restarted. The deploy
# runs it instead of staging_reset_db.sh when a dump of the released commit exists, so the new
# code (and its migrations) is tested against the data the last release left.
#   misc/staging_restore.sh <dump dir>      e.g. /opt/mycelium-staging-dumps/released
#
# The schema in the dump is the OLD one: migrating it to the new code's is the caller's job.
set -euo pipefail
source "$(dirname "$0")/staging_env.sh"

SRC="$(readlink -f "${1:?usage: staging_restore.sh <dump dir>}")"

cd "$APP_DIR"
source venv/bin/activate
# vesta reads the databases to restore from server.ini: the staging config, checked first
cp "$STAGING_INI" "$APP_DIR/server.ini"
check_staging_ini_dbs
# everything vesta would refuse, checked while staging still runs
for f in db.dump uniauth.dump; do
  [ -f "$SRC/$f" ] || { echo "!! $SRC/$f is missing: staging left as it is"; exit 1; }
done
grep -Eqi '^[[:space:]]*ALLOW_REBUILD[[:space:]]*=[[:space:]]*(true|yes|on|1)[[:space:]]*$' "$STAGING_INI" \
  || { echo "!! no ALLOW_REBUILD = true in $STAGING_INI: staging left as it is"; exit 1; }

echo ">> stopping $SERVICE"
$SYSTEMCTL stop "$SERVICE" "$WORKER"
# started again whatever happens below: a failed restore never leaves staging down
trap 'echo ">> starting $SERVICE"; $SYSTEMCTL start "$SERVICE" "$WORKER"' EXIT
# as the staging role (CREATEDB, no superuser)
vesta db restore "$SRC"
