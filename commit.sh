#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
    echo "Usage: $0 \"<commit message>\"" >&2
    exit 1
fi

git add -A
git commit -m "$1"
git push -u origin main
