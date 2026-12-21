#!/usr/bin/env bash
# check-mapshare.sh — verify the MapShare slug + access code for the CURRENT device.
#
# Why this exists: only a real Start/Stop Track cycle exercises MAPSHARE_PASSWORD in
# production, and that path sends no error reply on failure. This script tests the same
# credential from your laptop, for free, before you rely on it off-grid.
#
# The access code is read with `read -s` (never echoed, never in your shell history,
# never passed as an argv that shows up in `ps`).
#
# Usage:  ./scripts/check-mapshare.sh [slug]        (slug defaults to "trailscribe")
set -uo pipefail

SLUG="${1:-trailscribe}"
BASE="https://share.garmin.com"
FEED="$BASE/Feed/Share/$SLUG"

echo "Feed: $FEED"
echo

# --- Step 1: does the page exist at all? -------------------------------------------
# Calibrated 2026-09-11 against a known-bogus slug:
#   401 = page EXISTS and is password-protected   (what we want)
#   200 = NO such page -> Garmin serves an empty feed  (silent-failure case)
UNAUTH=$(curl -sS -o /dev/null -m 20 -w '%{http_code}' "$FEED")
case "$UNAUTH" in
  401) echo "[1/2] slug '$SLUG': EXISTS, password-protected (HTTP 401) — correct." ;;
  200) echo "[1/2] slug '$SLUG': HTTP 200 unauthenticated."
       echo "      WARNING: a NON-EXISTENT slug also returns 200 with an empty feed."
       echo "      Either this page has no access code, or the slug is wrong." ;;
  *)   echo "[1/2] slug '$SLUG': unexpected HTTP $UNAUTH — check $BASE/$SLUG in a browser." ;;
esac
echo

# --- Step 2: does the access code work? --------------------------------------------
printf 'MapShare access code (input hidden, press Enter to skip): '
read -rs CODE; echo; echo
if [ -z "${CODE:-}" ]; then echo "[2/2] skipped."; exit 0; fi

# Garmin uses HTTP Basic with an EMPTY username and the access code as the password.
# Window: last 30 days, matching what the Worker asks for on a Stop Track.
D1=$(date -u -d '30 days ago' +%Y-%m-%dT%H:%M:%SZ)
BODY=$(mktemp); trap 'rm -f "$BODY"' EXIT
CODE_HTTP=$(curl -sS -m 30 -o "$BODY" -w '%{http_code}' -u ":$CODE" "$FEED?d1=$D1")
unset CODE

case "$CODE_HTTP" in
  200)
    # NB: `grep -c` prints 0 AND exits 1 when there are no matches, so a
    # `|| echo 0` fallback appends a SECOND 0 and yields "0\n0" — which then
    # blows up the integer test below. Count with wc instead: it always prints
    # one number and always exits 0.
    PINGS=$(grep -o '<Placemark' "$BODY" 2>/dev/null | wc -l | tr -d '[:space:]')
    echo "[2/2] access code ACCEPTED (HTTP 200)."
    echo "      placemarks in last 30 days: $PINGS"
    if [ "$PINGS" -eq 0 ]; then
      echo "      NOTE: authenticated but empty. Expected if you have not tracked recently."
      echo "      In production this logs 'track_no_pings' and refuses to publish (#197)."
    fi
    ;;
  302)
    # Seen 2026-09-12/13: the access code is ACCEPTED (a wrong code still gets
    # 401) but the feed redirects to the site root and then the login page.
    # Cause both times: the MapShare toggle was OFF in Garmin Explore ->
    # MapShare (device user's account). The Worker follows the redirect,
    # parses the login HTML as KML, finds no placemarks, and refuses the
    # track. Turn MapShare on and accept the consent prompt; also confirm
    # the address shown there matches MAPSHARE_KEY.
    echo "[2/2] access code accepted but the feed REDIRECTED (HTTP 302)."
    echo "      MapShare is almost certainly switched OFF for this account, or"
    echo "      this slug is no longer the account's MapShare address."
    echo "      Fix: Garmin Explore -> MapShare -> toggle On (+ consent), and"
    echo "      check the address there matches MAPSHARE_KEY."
    ;;
  401|403)
    echo "[2/2] access code REJECTED (HTTP $CODE_HTTP)."
    echo "      The MAPSHARE_PASSWORD secret will fail the same way."
    echo "      Fix: Garmin Explore -> MapShare -> Access Code, then type it at a silent prompt:"
    echo "        read -rsp 'Access code: ' C; echo; printf '%s' \"\$C\" | pnpm exec wrangler secret put MAPSHARE_PASSWORD --env production; unset C"
    echo "      (The code is never echoed and never lands in shell history.)"
    ;;
  *) echo "[2/2] unexpected HTTP $CODE_HTTP" ;;
esac
