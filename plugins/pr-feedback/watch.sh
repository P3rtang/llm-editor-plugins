#!/usr/bin/env bash
# pr-feedback watch.sh: watch a GitHub PR for new feedback and exit
# (with the new items printed) as soon as something lands. The exit is
# the notification: run it as an OpenCode background shell command and
# session completion wakes the agent, which then fetches full details.
#
# Checks gh endpoints every POLL seconds as a fallback, and also
# every second for the receiver flag file (touched by receiver.py on
# webhook delivery), so with the tunnel webhook live, feedback wakes
# the session in ~1s instead of up to one poll interval.
#
# Usage:
#   watch.sh <owner/repo> <pr-number> [poll-seconds]
#   GH_REPO=owner/repo PR=59 POLL=45 watch.sh
#
# Baseline is the latest feedback timestamp per endpoint at start;
# anything newer (issue comments, review comments, submitted reviews)
# triggers the exit. Requires the GitHub CLI (`gh`), authenticated.
set -u

REPO="${1:-${GH_REPO:-}}"
PR="${2:-${PR:-}}"
INTERVAL="${3:-${POLL:-45}}"
FLAG="${PR_FEEDBACK_FLAG:-/tmp/opencode/pr-feedback-new}"

if [ -z "$REPO" ] || [ -z "$PR" ]; then
  echo "usage: watch.sh <owner/repo> <pr-number> [poll-seconds]" >&2
  exit 2
fi
command -v gh >/dev/null 2>&1 || { echo "error: gh CLI not found in PATH" >&2; exit 2; }

# ghapi runs gh with a freshly minted GitHub App installation token
# when PR_FEEDBACK_MINT points at a minter script (see
# tools/github-app-token/mint-token.sh; it caches internally, so
# per-call minting is cheap and tokens never expire under us).
# Without it, plain `gh` auth is used.
ghapi() {
  if [ -n "${PR_FEEDBACK_MINT:-}" ]; then
    GH_TOKEN=$("$PR_FEEDBACK_MINT") gh api "$@"
  else
    gh api "$@"
  fi
}

max_field() { # endpoint, time-field -> latest timestamp or ""
  ghapi "$1" --jq "[.[].$2 // empty] | max // \"\"" 2>/dev/null || echo ""
}

flag_mtime() { stat -c %Y "$FLAG" 2>/dev/null || echo 0; }

# check_new prints any feedback newer than baseline; returns 0 iff found.
check_new() {
  local cur_issue cur_rc cur_rev found=0
  cur_issue=$(max_field "repos/$REPO/issues/$PR/comments" "created_at")
  cur_rc=$(max_field "repos/$REPO/pulls/$PR/comments" "created_at")
  cur_rev=$(max_field "repos/$REPO/pulls/$PR/reviews" "submitted_at")
  [ -z "$cur_issue" ] && [ -z "$cur_rc" ] && [ -z "$cur_rev" ] && return 1

  if [ -n "$cur_issue" ] && [[ "$cur_issue" > "${base_issue:-}" ]]; then
    echo "== NEW issue comments on $REPO#$PR (since ${base_issue:-start}) =="
    ghapi "repos/$REPO/issues/$PR/comments" --jq ".[] | select(.created_at > \"${base_issue:-}\") | {user:.user.login, created_at, html_url, body:.body[0:1500]}"
    found=1
  fi
  if [ -n "$cur_rc" ] && [[ "$cur_rc" > "${base_rc:-}" ]]; then
    echo "== NEW review comments on $REPO#$PR (since ${base_rc:-start}) =="
    ghapi "repos/$REPO/pulls/$PR/comments" --jq ".[] | select(.created_at > \"${base_rc:-}\") | {user:.user.login, created_at, html_url, path, body:.body[0:1500]}"
    found=1
  fi
  if [ -n "$cur_rev" ] && [[ "$cur_rev" > "${base_rev:-}" ]]; then
    echo "== NEW reviews on $REPO#$PR (since ${base_rev:-start}) =="
    ghapi "repos/$REPO/pulls/$PR/reviews" --jq ".[] | select(.submitted_at != null and .submitted_at > \"${base_rev:-}\") | {user:.user.login, submitted_at, state, html_url, body:.body[0:1500]}"
    found=1
  fi
  [ "$found" = "1" ]
}

base_issue=$(max_field "repos/$REPO/issues/$PR/comments" "created_at")
base_rc=$(max_field "repos/$REPO/pulls/$PR/comments" "created_at")
base_rev=$(max_field "repos/$REPO/pulls/$PR/reviews" "submitted_at")
echo "watching $REPO#$PR every ${INTERVAL}s + webhook flag $FLAG (baseline issue=${base_issue:-none} review_comments=${base_rc:-none} reviews=${base_rev:-none})"

consumed_flag=$(flag_mtime)
elapsed=$INTERVAL
while true; do
  sleep 1
  elapsed=$((elapsed + 1))

  due=0
  cur_flag=$(flag_mtime)
  if [ "$cur_flag" != "$consumed_flag" ]; then
    # Webhook delivery: check now instead of waiting out the interval.
    # Consume unconditionally — the gh check is authoritative; a flag
    # for another repo/PR simply finds nothing and polling resumes.
    consumed_flag="$cur_flag"
    due=1
  elif [ "$elapsed" -ge "$INTERVAL" ]; then
    due=1
  fi

  if [ "$due" = "1" ]; then
    if check_new; then
      exit 0
    fi
    elapsed=0
  fi
done
