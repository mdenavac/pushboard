#!/bin/sh
# Regenerate SHA256SUMS. Run after any change to index.html.
cd "$(dirname "$0")" || exit 1
shasum -a 256 index.html > SHA256SUMS
cat SHA256SUMS
