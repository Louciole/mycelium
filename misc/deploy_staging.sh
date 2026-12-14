#!/usr/bin/env bash
# Deploys the commit checked out in the cwd (the CI checkout) to staging, then checks it
# answers. Databases are reset by misc/staging_reset_db.sh.

set -euo pipefail
source "$(dirname "$0")/staging_env.sh"

SRC="$(pwd)"                                # the CI checkout at this commit
echo ">> deploying ${1:-HEAD} from $SRC -> $APP_DIR"

# ---- 1. sync code onto the box (keeps the venv; uploads go: the DB is reset below) --
rsync -a --delete   --exclude '.git'   --exclude 'venv'   --exclude 'node_modules'   --exclude 'server.ini'   --exclude 'serviceAccountKey.json'   "$SRC"/ "$APP_DIR"/

cd "$APP_DIR"

# ---- 2. dependencies (venv persists in APP_DIR) --------------------------
# (created here, by the runner: a venv made as root, or on a python under /root, can't be used)
if [ ! -d venv ]; then "$PYTHON" -m venv venv; fi
source venv/bin/activate
pip install -q -r requirements.txt
vesta install

# ---- 3. Firebase key (push notifications) --------------------------------
# Kept off-repo, provided as a masked/protected GitLab CI/CD variable
# (Settings > CI/CD > Variables). Never committed; decoded onto the box at deploy time.
if [ -n "${FIREBASE_ADMIN_KEY_BASE64:-}" ]; then
  echo "$FIREBASE_ADMIN_KEY_BASE64" | base64 -d > "$APP_DIR/serviceAccountKey.json"
  chmod 600 "$APP_DIR/serviceAccountKey.json"
else
  echo "!! FIREBASE_ADMIN_KEY_BASE64 not set in CI/CD variables — push notifications will stay disabled"
fi

# ---- 4. databases + demo data, restart -----------------------------------
# nginx serves static/ and the uploads from $APP_DIR itself (misc/nginx_staging, [PATH]):
# nothing to publish.
# Once the project ships migrations (db/migrations) AND a dump of the commit running in
# production exists, staging is restored from that dump instead of reset: the new code is
# tested on the data the last release left, after its migrations ran. Otherwise: the demo data.
SMOKE_DEMO=1   # does the database hold the demo account? (the smoke test logs in with it)
if [ -d "$APP_DIR/db/migrations" ] && [ -d "$DUMPS_DIR/released" ]; then
  SMOKE_DEMO=0   # the dump is what an e2e run left: no demo account
  bash "$APP_DIR/misc/staging_restore.sh" "$DUMPS_DIR/released"
  # the dump has the OLD schema: migrate it (timed: a migration over 30 s on this data fails
  # the deploy), then restart so the app sees the new one
  (cd "$APP_DIR" && source venv/bin/activate && vesta migrate apply --max-seconds 30)
  $SYSTEMCTL restart "$SERVICE" "$WORKER"
else
  bash "$APP_DIR/misc/staging_reset_db.sh"
fi

# What staging runs: the e2e job checks it is still the commit it was started for
echo "${1:-$(git -C "$SRC" rev-parse HEAD 2>/dev/null || echo unknown)}" > "$APP_DIR/REVISION"

# ---- 5. does it answer, with its demo data? ------------------------------
SMOKE_DEMO="$SMOKE_DEMO" bash "$APP_DIR/misc/staging_smoke.sh"

echo ">> deployed: $(git -C "$SRC" rev-parse --short HEAD 2>/dev/null || echo "${1:-?}")"

# -------------------------------------------------------------------------
# ONE-TIME SETUP on this box (not done by CI):
#
#   sudo mkdir -p /opt/mycelium-staging /etc/mycelium
#   sudo chown -R gitlab-runner:gitlab-runner /opt/mycelium-staging
#   sudo chmod 755 /opt/mycelium-staging   # nginx (www-data) walks it to static/
#
#   # where the e2e data dumps live (misc/staging_dump.sh), outside APP_DIR: rsync --delete spares it
#   sudo mkdir -p /opt/mycelium-staging-dumps && sudo chown gitlab-runner:gitlab-runner /opt/mycelium-staging-dumps
#
#   # the staging config (secrets) — see misc/staging.ini.example
#   sudo install -m 600 -o gitlab-runner misc/staging.ini.example /etc/mycelium/staging.ini
#   # then edit /etc/mycelium/staging.ini with real values
#
#   # postgres role for staging
#   # CREATEDB: the deploy drops and recreates its own databases as this role (never a superuser)
#   sudo -u postgres psql -c "CREATE USER mycelium_staging WITH PASSWORD '...' CREATEDB;"
#   # (a plain role is enough: vesta >= 1.3.5 creates no postgres_fdw link)
#
#   # the HTTP basic auth in front of staging (misc/nginx_staging); the CI gets the same
#   # login as a masked CI/CD variable STAGING_BASIC_AUTH = user:password (smoke + e2e)
#   sudo apt install apache2-utils && sudo htpasswd -c /etc/nginx/.htpasswd-staging <user>
#
#   # nginx site (fills [PATH] = /opt/mycelium-staging and [CONTENT.SECRET])
#   cd /opt/mycelium-staging && venv/bin/vesta nginx setup staging
#   sudo nginx -t && sudo service nginx reload
#
#   # systemd unit
#   sudo cp misc/mycelium-staging.service misc/mycelium-staging-worker.service /etc/systemd/system/
#   sudo systemctl daemon-reload && sudo systemctl enable mycelium-staging mycelium-staging-worker
#
#   # the e2e job (.gitlab-ci.yml, e2e-staging) runs Playwright on this box, as the runner
#   sudo apt install nodejs npm
#   # system libraries as root, the browser itself as the runner (it looks in ITS cache):
#   cd <any checkout> && sudo npx playwright install-deps chromium
#   sudo -u gitlab-runner npx playwright install chromium
#
#   # let the runner restart the service without a password (systemctl only, no psql):
#   misc/mycelium-staging.sudoers -> /etc/sudoers.d/mycelium-staging (0440), then visudo -cf on it
# -------------------------------------------------------------------------
