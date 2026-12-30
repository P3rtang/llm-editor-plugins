#!/usr/bin/env bash
# AI-review worker (prototype): spawned detached by receiver.py's
# /ai-review route when AI_REVIEW_WORKER points here. Runs ONE
# headless OpenCode session that reviews the PR and posts a single
# COMMENT review (prototype: comment-only, no approve/request-changes,
# no file edits).
#
# Usage: ai-review-worker.sh <owner/repo> <pr-number>
# The repo must be cloned at ~/projects/<repo-name> on this machine.
set -euo pipefail

repo="${1:?owner/repo required}"
pr="${2:?pr number required}"
dir="$HOME/projects/${repo##*/}"

if [[ ! -d "$dir/.git" ]]; then
  echo "ai-review-worker: no local clone at $dir" >&2
  exit 1
fi

# Universal review template lives next to this script (versioned,
# editable without touching the worker). Resolve it to an absolute
# path BEFORE cd (a relative $0 breaks after the cd — caught by a
# fake-opencode test), then embed it into the prompt: a headless
# session must not be asked to read outside its workspace.
# Command-substitution output is not re-evaluated, so template
# contents are inert here.
TEMPLATE="$(cd "$(dirname "$0")" && pwd)/review-template.md"
template_text="$(cat "$TEMPLATE")"

cd "$dir"

# Optional per-repo overlay: if the target repo carries
# .ai-review.md, the session reads it (workspace-local read) for
# focus areas/terminology/safe commands. It is subordinate to the
# universal template's safety/evidence/format rules.
overlay_note="If $repo has a .ai-review.md in its root, read it and apply it as a repo overlay under the template below."

prompt="Review pull request #$pr of $repo and post your review to GitHub.

$overlay_note

Follow the universal review template below exactly:

$template_text"

# systemd user services have a minimal PATH without ~/.opencode/bin;
# resolve explicitly (first hit observed live: worker died with
# "opencode: not found" on its first real spawn).
OPENCODE="$(command -v opencode || true)"
if [[ -z "$OPENCODE" ]]; then
  OPENCODE="$HOME/.opencode/bin/opencode"
fi

# Lifecycle lines for the extension's reviewer-row status endpoint
# (receiver.py /ai-review-status): running at start, done/error with
# the opencode exit code at exit.
STATUS_LOG="${AI_REVIEW_STATUS_LOG:-$HOME/.local/state/llm-editor-plugins/ai-review-status.jsonl}"
mkdir -p "$(dirname "$STATUS_LOG")"
printf '{"event":"ai_review_worker_running","repo":"%s","pr":%s,"received_at":"%s"}\n' \
  "$repo" "$pr" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$STATUS_LOG"

# Optional model pin (AI_REVIEW_MODEL=provider/model). The account
# default proved fragile live ("Model is unavailable" from the
# provider); an explicit pin makes worker failures diagnosable.
model_args=()
if [[ -n "${AI_REVIEW_MODEL:-}" ]]; then
  model_args+=(--model "$AI_REVIEW_MODEL")
fi

"$OPENCODE" run --standalone "${model_args[@]}" --title "AI review $repo#$pr" "$prompt"
code=$?

event="ai_review_worker_done"
if [[ $code -ne 0 ]]; then
  event="ai_review_worker_error"
fi
printf '{"event":"%s","repo":"%s","pr":%s,"exit_code":%s,"received_at":"%s"}\n' \
  "$event" "$repo" "$pr" "$code" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$STATUS_LOG"

exit "$code"
