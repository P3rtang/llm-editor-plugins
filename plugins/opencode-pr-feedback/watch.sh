#!/usr/bin/env bash
# opencode-pr-feedback: watch a GitHub PR for new feedback and exit
# (with the new items printed) as soon as something lands. The exit is
# the notification: run it as an OpenCode background shell command and
# session completion wakes the agent, which then fetches full details.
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

if [ -z "$REPO" ] || [ -z "$PR" ]; then
  echo "usage: watch.sh <owner/repo> <pr-number> [poll-seconds]" >&2
  exit 2
fi
command -v gh >/dev/null 2>&1 || { echo "error: gh CLI not found in PATH" >&2; exit 2; }

max_field() { # endpoint, time-field -> latest timestamp or ""
  gh api "$1" --jq "[.[].$2 // empty] | max // \"\"" 2>/dev/null || echo ""
}

base_issue=$(max_field "repos/$REPO/issues/$PR/comments" "created_at")
base_rc=$(max_field "repos/$REPO/pulls/$PR/comments" "created_at")
base_rev=$(max_field "repos/$REPO/pulls/$PR/reviews" "submitted_at")
echo "watching $REPO#$PR every ${INTERVAL}s (baseline issue=${base_issue:-none} review_comments=${base_rc:-none} reviews=${base_rev:-none})"

while true; do
  sleep "$INTERVAL"
  cur_issue=$(max_field "repos/$REPO/issues/$PR/comments" "created_at")
  cur_rc=$(max_field "repos/$REPO/pulls/$PR/comments" "created_at")
  cur_rev=$(max_field "repos/$REPO/pulls/$PR/reviews" "submitted_at")
  [ -z "$cur_issue" ] && [ -z "$cur_rc" ] && [ -z "$cur_rev" ] && continue

  found=0
  if [ -n "$cur_issue" ] && [[ "$cur_issue" > "${base_issue:-}" ]]; then
    echo "== NEW issue comments on $REPO#$PR (since ${base_issue:-start}) =="
    gh api "repos/$REPO/issues/$PR/comments" --jq ".[] | select(.created_at > \"${base_issue:-}\") | {user:.user.login, created_at, html_url, body:.body[0:1500]}"
    found=1
  fi
  if [ -n "$cur_rc" ] && [[ "$cur_rc" > "${base_rc:-}" ]]; then
    echo "== NEW review comments on $REPO#$PR (since ${base_rc:-start}) =="
    gh api "repos/$REPO/pulls/$PR/comments" --jq ".[] | select(.created_at > \"${base_rc:-}\") | {user:.user.login, created_at, html_url, path, body:.body[0:1500]}"
    found=1
  fi
  if [ -n "$cur_rev" ] && [[ "$cur_rev" > "${base_rev:-}" ]]; then
    echo "== NEW reviews on $REPO#$PR (since ${base_rev:-start}) =="
    gh api "repos/$REPO/pulls/$PR/reviews" --jq ".[] | select(.submitted_at != null and .submitted_at > \"${base_rev:-}\") | {user:.user.login, submitted_at, state, html_url, body:.body[0:1500]}"
    found=1
  fi
  [ "$found" = "1" ] && exit 0
done
