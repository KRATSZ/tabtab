#!/bin/sh
set -eu

usage() {
    printf '%s\n' 'Usage: scripts/quickstart.sh [--install-bun] [--no-open] [--dry-run]' \
        '  --install-bun  Install Bun from bun.com if it is missing.' \
        '  --no-open      Build the app and print its path.' \
        '  --dry-run      Print the steps without running them.'
}

install_bun=false
open_app=true
dry_run=false
for option do
    case "$option" in
        --install-bun) install_bun=true ;;
        --no-open) open_app=false ;;
        --dry-run) dry_run=true ;;
        -h|--help) usage; exit 0 ;;
        *) printf 'Unknown option: %s\n' "$option" >&2; usage >&2; exit 2 ;;
    esac
done

cd "$(CDPATH='' cd "$(dirname "$0")/.." && pwd -P)"
app=build/PromptTab.app

if "$dry_run"; then
    printf '%s\n' 'make require-bun'
    if "$install_bun"; then
        printf '%s\n' 'If Bun is missing, run the official installer from bun.com.'
    fi
    printf '%s\n' 'make cert' 'make app'
    if "$open_app"; then
        printf 'open %s\n' "$app"
    else
        printf 'Show app path: %s/%s\n' "$PWD" "$app"
    fi
    exit 0
fi

if [ "$(uname -s)" != Darwin ]; then
    printf '%s\n' 'Prompt Tab requires macOS.' >&2
    exit 1
fi

export PATH="$PATH:${BUN_INSTALL:-$HOME/.bun}/bin"
printf '%s\n' 'Checking for Bun'
if ! make require-bun; then
    if [ "${BUN+x}" = x ]; then
        printf '%s\n' 'Correct or unset the BUN override, then retry.' >&2
        exit 1
    fi
    if ! "$install_bun"; then
        printf '%s\n' 'Run scripts/quickstart.sh --install-bun to install Bun and continue.' >&2
        exit 1
    fi
    printf '%s\n' 'Installing Bun from bun.com'
    installer=$(mktemp)
    trap 'rm "$installer"' EXIT
    curl -fsSL -o "$installer" https://bun.com/install
    # The build finds Bun in this process's PATH. Skip the installer's shell profile edits.
    SHELL=/bin/sh /bin/bash "$installer"
    make require-bun
fi

printf '%s\n' 'Preparing the local signing certificate'
make cert
printf '%s\n' 'Building Prompt Tab'
make app
printf 'App ready: %s/%s\n' "$PWD" "$app"
if "$open_app"; then
    open "$app"
fi
