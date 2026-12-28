#!/usr/bin/env bash
# Install pr-feedback adapters for one harness:
#   install.sh opencode     bundle -> ~/.config/opencode/plugins/pr-feedback.js
#   install.sh copilot      copy   -> ~/.copilot/extensions/pr-feedback/
#   install.sh vscode       print chat.pluginLocations snippet (Agent Plugin)
#   install.sh app          same extension dir as copilot (Copilot app loads it too)
#   install.sh daemon       print systemd service notes (receiver + daemon)
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
case "${1:-}" in
  opencode)
    command -v bun >/dev/null || { echo "error: bun not found (needed to bundle core+adapter)"; exit 2; }
    mkdir -p ~/.config/opencode/plugins
    bun build "$HERE/opencode/pr-feedback.js" --target=node --format=esm \
      --outfile ~/.config/opencode/plugins/pr-feedback.js
    echo "installed ~/.config/opencode/plugins/pr-feedback.js (restart OpenCode)"
    ;;
  copilot|app)
    dest="$HOME/.copilot/extensions/pr-feedback"
    mkdir -p "$dest"
    cp "$HERE/copilot/extension.mjs" "$dest/extension.mjs"
    # Real core replaces the repo-layout shim in the installed package.
    cp "$HERE/core.mjs" "$dest/core.mjs"
    echo "installed $dest (start with: copilot --experimental)"
    ;;
  vscode)
    cat <<EOF
Add this plugin directory to VS Code user settings (chat.pluginLocations):

  "chat.pluginLocations": {
    "$HERE/copilot-plugin": true
  }

Then use the watch-pr skill / arm the daemon (see copilot-plugin/skills/watch-pr/SKILL.md).
The plugin's hooks drain the daemon inbox at sessionStart/agentStop.
EOF
    ;;
  daemon)
    cat <<EOF
1. Webhook receiver (already used by the OpenCode plugin via the flag file):
     cp $HERE/deploy/pr-feedback-receiver.service ~/.config/systemd/user/
     systemctl --user daemon-reload
     systemctl --user enable --now pr-feedback-receiver
2. Daemon: arm starts it detached automatically. For systemd:
     cp $HERE/deploy/pr-feedbackd.service ~/.config/systemd/user/
     systemctl --user daemon-reload
     systemctl --user enable --now pr-feedbackd
EOF
    ;;
  *)
    echo "usage: install.sh opencode|copilot|app|vscode|daemon" >&2
    exit 2
    ;;
esac
