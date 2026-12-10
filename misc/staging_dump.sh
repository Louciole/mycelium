#!/usr/bin/env bash
# Dumps what the e2e run left in staging (both databases + the uploaded files: `vesta db dump`)
# into $DUMPS_DIR/<name>, where <name> is the commit. The dump of the commit that goes to
# production is the base of the next upgrade test (misc/staging_restore.sh).
#   misc/staging_dump.sh <name>
set -euo pipefail
source "$(dirname "$0")/staging_env.sh"

NAME="${1:?usage: staging_dump.sh <name>}"

cd "$APP_DIR"
source venv/bin/activate
check_staging_ini_dbs

# written to <name>.tmp then renamed by vesta: a half-written dump is never picked up
vesta db dump "$DUMPS_DIR/$NAME"

# keep the last 5 dumps, and whatever `released` points at
KEEP="$(readlink -f "$DUMPS_DIR/released" 2>/dev/null || true)"
ls -1dt "$DUMPS_DIR"/*/ 2>/dev/null | sed 's:/$::' | tail -n +6 | while read -r old; do
  [ "$(readlink -f "$old")" = "$KEEP" ] || rm -rf "$old"
done
echo ">> dump done: $(du -sh "$DUMPS_DIR/$NAME" | cut -f1)"
