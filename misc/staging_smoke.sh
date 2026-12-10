#!/usr/bin/env bash
# Is staging up, with its demo data? Waits for the app, logs the demo `test` account in
# and looks for the public server.
#   - through the local nginx (fatal): app + nginx + databases + demo data. Cloudflare is
#     skipped on purpose: it may challenge or rate-limit curl, which says nothing about a deploy.
#   - through the public URL (a warning only): the whole path, Cloudflare included.
#   misc/staging_smoke.sh
# SMOKE_DEMO=0 (a database restored from an e2e dump, which has no demo account): the app
# answers, and the login endpoint reaches the databases without a server error (a bad
# password is the expected answer). Nothing else is assumed about the data.
set -euo pipefail
source "$(dirname "$0")/staging_env.sh"
HOST="${STAGING_URL#https://}"
# staging is behind HTTP basic auth (misc/nginx_staging): "user:password", a CI/CD variable
AUTH=(); [ -n "${STAGING_BASIC_AUTH:-}" ] && AUTH=(-u "$STAGING_BASIC_AUTH")
# the Cloudflare WAF skip rule's secret header (STAGING_CF_TOKEN), for the public check
[ -n "${STAGING_CF_TOKEN:-}" ] && AUTH+=(-H "x-ci-token: $STAGING_CF_TOKEN")
HDR="$(mktemp)"; trap 'rm -f "$HDR"' EXIT

# check <base url> [curl args...]
check() {
  local base="$1"; shift
  local code answer servers cookies
  for i in $(seq 1 60); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "${AUTH[@]}" "$@" "$base/" || true)"
    [ "$code" = 200 ] && break
    [ "$i" = 60 ] && { echo "!! $base still answers '$code' after 60 tries"; return 1; }
    sleep 2
  done
  if [ "${SMOKE_DEMO:-1}" = 0 ]; then
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "${AUTH[@]}" "$@" -X POST "$base/login" --get \
      --data-urlencode "email=smoke@invalid.test" --data-urlencode "password=not-a-password" || true)"
    case "$code" in 2??|3??|4??) return 0 ;; *) echo "!! login endpoint answers '$code' (server error?)"; return 1 ;; esac
  fi
  answer="$(curl -s --max-time 20 -D "$HDR" "${AUTH[@]}" "$@" -X POST "$base/login" --get \
    --data-urlencode "email=test@test.com" --data-urlencode "password=azertyiop")"
  [ "$(echo "$answer" | tr -d '[:space:]"')" = ok ] || { echo "!! demo login failed: ${answer:0:200}"; return 1; }
  # The session cookies are Secure: over plain http curl drops them from its jar, so read the
  # Set-Cookie headers and send the cookies back by hand.
  cookies="$(tr -d '\r' < "$HDR" | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*\).*/\1/p' | paste -sd';' | sed 's/;/; /g')"
  servers="$(curl -s --max-time 20 -H "Cookie: $cookies" "${AUTH[@]}" "$@" -X POST "$base/get_user_servers")"
  echo "$servers" | grep -q "Mycelium Lounge" || { echo "!! the demo servers are missing: ${servers:0:200}"; return 1; }
}

echo ">> smoke: local nginx"
check "http://$HOST" --resolve "$HOST:80:127.0.0.1"
echo ">> smoke OK (local nginx)"

echo ">> smoke: public URL"
if check "$STAGING_URL"; then
  echo ">> smoke OK (public)"
else
  echo "!! the public URL fails (Cloudflare, DNS?): the deploy itself is fine"
fi
