#!/usr/bin/env bash
# mint-token.sh — print a GitHub App installation access token.
#
# Signs a short-lived app JWT with the app private key (openssl,
# RS256), exchanges it for an installation token, caches that token
# until shortly before its expiry, and prints the token on stdout.
# Diagnostics go to stderr; stdout stays machine-readable so callers
# can do:  GH_TOKEN=$(mint-token.sh) gh api ...
#
# Required env:
#   GH_APP_ID            numeric App ID (app settings page; not secret)
#   GH_APP_INSTALL_ID    installation ID for the target repo (not secret)
# Optional env:
#   GH_APP_PEM           private key path
#                        (default ~/.config/llm-agent/github-app.pem)
#   GH_APP_TOKEN_CACHE   cache file (default /tmp/opencode/github-app-token)
set -euo pipefail

APP_ID="${GH_APP_ID:?set GH_APP_ID to the GitHub App ID}"
INSTALL_ID="${GH_APP_INSTALL_ID:?set GH_APP_INSTALL_ID to the installation ID}"
PEM="${GH_APP_PEM:-$HOME/.config/llm-agent/github-app.pem}"
CACHE="${GH_APP_TOKEN_CACHE:-/tmp/opencode/github-app-token}"

fail() { echo "mint-token: $*" >&2; exit 1; }

[ -r "$PEM" ] || fail "private key not readable: $PEM"

# Reuse cached token while it has >60s of life left.
now=$(date +%s)
if [ -r "$CACHE" ]; then
  read -r cached_exp cached_token < "$CACHE" || true
  if [ -n "${cached_exp:-}" ] && [ -n "${cached_token:-}" ] && [ "$cached_exp" -gt $((now + 60)) ]; then
    printf '%s' "$cached_token"
    exit 0
  fi
fi

b64url() { openssl base64 -A -e | tr '+/' '-_' | tr -d '='; }

iat=$((now - 60))
exp=$((now + 540)) # app JWTs may live at most 10 minutes
header=$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)
payload=$(printf '{"iat":%s,"exp":%s,"iss":%s}' "$iat" "$exp" "$APP_ID" | b64url)
signing_input="$header.$payload"
signature=$(printf '%s' "$signing_input" | openssl dgst -sha256 -sign "$PEM" -binary | b64url)
jwt="$signing_input.$signature"

response=$(
  curl -sS -X POST \
    -H "Authorization: Bearer $jwt" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "https://api.github.com/app/installations/$INSTALL_ID/access_tokens"
) || fail "token exchange request failed"

token=$(printf '%s' "$response" | python3 -c '
import json, sys
d = json.load(sys.stdin)
if "token" not in d:
    print(d.get("message", "unknown error"), file=sys.stderr)
    sys.exit(1)
print(d["token"])
' 2>&1) || fail "GitHub rejected the exchange: $token"

expires_at=$(printf '%s' "$response" | python3 -c '
import json, sys
from datetime import datetime, timezone
d = json.load(sys.stdin)
print(int(datetime.fromisoformat(d["expires_at"].replace("Z", "+00:00")).timestamp()))
')

mkdir -p "$(dirname "$CACHE")"
( umask 077; printf '%s %s' "$expires_at" "$token" > "$CACHE" )

printf '%s' "$token"
