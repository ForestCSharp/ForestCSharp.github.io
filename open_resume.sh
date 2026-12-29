#!/usr/bin/env sh

set -eu

script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
resume_file="${script_dir}/resume/forest-sharp-resume.html"

if [ ! -f "$resume_file" ]; then
    echo "Resume file not found: $resume_file" >&2
    exit 1
fi

if command -v open >/dev/null 2>&1; then
    open "$resume_file"
elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$resume_file" >/dev/null 2>&1 &
elif command -v start >/dev/null 2>&1; then
    start "$resume_file"
else
    echo "Open this file in your browser:"
    echo "$resume_file"
fi
