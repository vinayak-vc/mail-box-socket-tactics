#!/bin/bash
# MailSocket: connect every installed AI agent app (Claude Desktop, Codex, Antigravity, Claude Code).
# macOS: double-click this file in Finder (it opens in Terminal). Linux: run it from a terminal.
# Safe to run again: it only adds or fixes the MailSocket entry (a backup copy of each config file
# is made first). Nothing else in your agent configs is touched.

cd "$(dirname "$0")/.." || exit 1

# A Terminal opened from Finder may not have Node on its PATH (Homebrew, nvm, Volta)
if ! command -v node >/dev/null 2>&1; then
  for dir in /opt/homebrew/bin /usr/local/bin "$HOME/.volta/bin"; do
    [ -x "$dir/node" ] && export PATH="$dir:$PATH"
  done
  # shellcheck disable=SC1091
  [ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 18 or newer is required but was not found."
  echo "Install it from https://nodejs.org (or: brew install node), then run this file again."
  read -r -p "Press Return to close"
  exit 1
fi

if ! node scripts/setup.js; then
  echo
  echo "Setup failed, see the message above."
  read -r -p "Press Return to close"
  exit 1
fi

echo
node scripts/setup-agents.js --auto
echo
echo 'When it says "Done", quit and reopen the agent apps so they load MailSocket.'
read -r -p "Press Return to close"
