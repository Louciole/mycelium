# Settings shared by the staging scripts (sourced, not run). MUST differ from prod.
# Overridable from the environment (the scripts are tested against a throwaway database).
: "${APP_DIR:=/opt/mycelium-staging}"          # the staging app, its static/ and uploads (nginx: [PATH])
: "${STAGING_INI:=/etc/mycelium/staging.ini}"  # the config (secrets) — off-repo
: "${SERVICE:=mycelium-staging}"               # systemd unit (prod: vesta/mycelium)
: "${WORKER:=mycelium-staging-worker}"         # its worker (jobs, periodic tasks)
: "${DB:=mycelium_staging}"                    # prod: mycelium
: "${AUTH_DB:=uniauth_staging}"                # prod: uniauth
: "${DB_USER:=mycelium_staging}"
: "${SYSTEMCTL:=sudo systemctl}"               # the only thing the runner may sudo (mycelium-staging.sudoers)
STAGING_URL=https://staging-mycelium.carbonlab.dev
# The app is developed and tested on 3.12 (the system's is 3.11). Built outside /root, which
# the runner and the service can't enter (a pyenv build is tied to its own path):
#   /root/.pyenv/plugins/python-build/bin/python-build 3.12.12 /opt/python-3.12.12
: "${PYTHON:=/opt/python-3.12.12/bin/python}"

# ---- safety: never, ever operate on a non-staging database --------------
case "$DB$AUTH_DB" in
  *staging*staging*) : ;;  # ok, both names contain "staging"
  *) echo "REFUSING: DB names don't look like staging ($DB / $AUTH_DB)"; exit 1 ;;
esac

# A value of the staging config.
ini_get() {
  "$PYTHON" -c 'import configparser, sys
p = configparser.ConfigParser(); p.read(sys.argv[1]); print(p.get(sys.argv[2], sys.argv[3]))' "$STAGING_INI" "$1" "$2"
}

# psql as the staging role (password from the config), never as a superuser: that role
# owns both databases and may create/drop them (CREATEDB), which is all the deploy needs.
staging_psql() {
  PGPASSWORD="$(ini_get DB DB_PASSWORD)" psql -h "$(ini_get DB DB_HOST)" -p "$(ini_get DB DB_PORT)" \
    -U "$DB_USER" -v ON_ERROR_STOP=1 -q "$@"
}

# Where the e2e data dumps live (one `vesta db dump` per commit: <sha>/{db.dump,uniauth.dump,
# files.tar}); `released` is a symlink to the dump of the commit running in production.
# Outside APP_DIR: the deploy's rsync --delete must not touch it.
: "${DUMPS_DIR:=/opt/mycelium-staging-dumps}"

# The databases `vesta db rebuild` really drops are the ones named in the staging config,
# not $DB/$AUTH_DB above: refuse unless both contain "staging".
check_staging_ini_dbs() {
  local name
  for name in "$(ini_get DB DB_NAME)" "$(ini_get UNIAUTH DB_NAME)"; do
    case "$name" in
      *staging*) : ;;
      *) echo "REFUSING: $STAGING_INI names a database that doesn't look like staging ('$name')"; exit 1 ;;
    esac
  done
}
