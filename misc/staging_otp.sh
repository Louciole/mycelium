#!/usr/bin/env bash
# The sign-up verification code of an account, read from staging's auth database.
# For the e2e suite (E2E_OTP_COMMAND): staging runs without DEBUG, so /get_debug_otp
# is closed. Usage: misc/staging_otp.sh <email>
set -euo pipefail
source "$(dirname "$0")/staging_env.sh"
# verif_code.id is the account's id. The email goes in as a psql variable, never into the SQL text.
printf '%s\n' "SELECT v.code FROM verif_code v JOIN account a ON a.id = v.id WHERE a.email = :'email';" \
  | staging_psql -At -d "$AUTH_DB" -v "email=$1"
