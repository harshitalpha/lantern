#!/bin/sh
# Lantern installer. One line, from anywhere:
#   curl -fsSL https://raw.githubusercontent.com/harshitalpha/lantern/main/install.sh | sh
#   ... | sh -s -- --scope project      (everyone in this repo)
#   ... | sh -s -- --scope local        (only you, only this repo)
# Or from a checkout:  sh install.sh [--scope user|project|local] [--dry-run] [--yes] [--version <tag>] [--from <tarball>]
# Safe to re-run. It never creates .lantern/ and never touches your project files except
# .claude/settings.json (project scope) or .claude/settings.local.json (local scope), via `claude plugin install`.

set -eu

REPO="${LANTERN_REPO:-harshitalpha/lantern}"
HOME_DIR="${LANTERN_HOME:-$HOME}/.lantern"

say() { printf '%s\n' "$*"; }
die() { printf 'lantern install: %s\nNothing was changed.\n' "$*" >&2; exit 1; }

DRY=0; VERSION=""
for a in "$@"; do
  case "$a" in --dry-run) DRY=1 ;; esac
done
prev=""
for a in "$@"; do
  [ "$prev" = "--version" ] && VERSION="$a"
  prev="$a"
done

command -v node >/dev/null 2>&1 || die "Node.js 22.13 or newer is required (https://nodejs.org)."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] 2>/dev/null || die "Node.js 22.13 or newer is required (found $(node -v))."
command -v claude >/dev/null 2>&1 || die "Claude Code (claude) is not on your PATH. Install it from https://code.claude.com first."

# Where is the code? A checkout next to this script, or a clone in ~/.lantern/lantern.
HERE=""
case "$0" in *install.sh) HERE="$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)" ;; esac
if [ -n "$HERE" ] && [ -f "$HERE/plugin/bin/lantern.js" ]; then
  ROOT="$HERE"
else
  case "$REPO" in *"harshitalpha"*) die "Set LANTERN_REPO=harshitalpha/lantern (the GitHub repository that hosts Lantern), or run this script from a checkout." ;; esac
  command -v git >/dev/null 2>&1 || die "git is required to download Lantern."
  ROOT="$HOME_DIR/lantern"
  export LANTERN_MARKETPLACE="${LANTERN_MARKETPLACE:-$REPO}"
  if [ "$DRY" = 1 ]; then
    say "[dry run] would clone https://github.com/$REPO into $ROOT${VERSION:+ at $VERSION}, then run: node $ROOT/plugin/bin/lantern.js install $*"
    exit 0
  fi
  mkdir -p "$HOME_DIR"
  if [ -d "$ROOT/.git" ]; then
    git -C "$ROOT" fetch --quiet --tags origin
    git -C "$ROOT" checkout --quiet "${VERSION:-main}"
    [ -z "$VERSION" ] && git -C "$ROOT" pull --quiet --ff-only
  else
    git clone --quiet ${VERSION:+--branch "$VERSION"} "https://github.com/$REPO" "$ROOT"
  fi
fi

exec node "$ROOT/plugin/bin/lantern.js" install "$@"
