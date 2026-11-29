#!/usr/bin/env bash
# Builds dist/hfy-intake.zip: the hfy-intake Lambda (handler.handler, nodejs22.x) of HFY-TSK-448. The function has no dependencies of its own
# (@aws-sdk/client-s3 comes from the Lambda runtime), so nothing is installed and no CodeArtifact token is needed.
# The zip holds scripts/intake/*.mjs at its root: no test, no fixture, no data. It is reproducible (sorted entries, fixed mtimes), so the same
# sources give the same bytes and the same key. Prints the CodeKey for infrastructure/hfy-intake.yaml, lambda/hfy-intake-<first 12 hex of the zip's SHA-256>.zip.
# A code change is a new key; never re-upload to a key a deployed change set already used.
# Usage: bash scripts/intake/package.sh   (run from anywhere in the checkout)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/scripts/intake"
STAGE="$(mktemp -d)"; trap 'rm -rf "$STAGE"' EXIT
[ -f "$SRC/handler.mjs" ] || { echo "package-intake: missing $SRC/handler.mjs" >&2; exit 1; }
cp "$SRC"/*.mjs "$STAGE/"
printf '{"type":"module"}\n' > "$STAGE/package.json"
find "$STAGE" -type f -exec touch -t 202001010000 {} +
mkdir -p "$ROOT/dist" && rm -f "$ROOT/dist/hfy-intake.zip"
( cd "$STAGE" && LC_ALL=C find . -type f | sed 's|^\./||' | LC_ALL=C sort | zip -qX "$ROOT/dist/hfy-intake.zip" -@ )
if command -v sha256sum >/dev/null 2>&1; then SHA="$(sha256sum "$ROOT/dist/hfy-intake.zip" | cut -d' ' -f1)"; else SHA="$(shasum -a 256 "$ROOT/dist/hfy-intake.zip" | cut -d' ' -f1)"; fi
echo "built $ROOT/dist/hfy-intake.zip ($(du -h "$ROOT/dist/hfy-intake.zip" | cut -f1))"
echo "CodeKey=lambda/hfy-intake-${SHA:0:12}.zip"
