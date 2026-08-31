#!/usr/bin/env bash
# Gate check for the pre-launch-audit pack: the audit report must exist and
# contain zero blockers. Runs in the target repo root.
set -u

REPORT="nightsmith-audit.md"

if [ ! -s "$REPORT" ]; then
  echo "GATE FAIL: $REPORT is missing or empty"
  exit 1
fi

if ! grep -qi '^## Blockers' "$REPORT"; then
  echo "GATE FAIL: $REPORT has no '## Blockers' section"
  exit 1
fi

# Extract the Blockers section (between '## Blockers' and the next '## ').
BLOCKERS=$(awk '/^## Blockers/{flag=1;next}/^## /{flag=0}flag' "$REPORT")

if echo "$BLOCKERS" | grep -q '\[BLOCKER\]'; then
  echo "GATE FAIL: blockers present:"
  echo "$BLOCKERS" | grep '\[BLOCKER\]'
  exit 1
fi

if ! echo "$BLOCKERS" | grep -qi 'NONE'; then
  echo "GATE FAIL: Blockers section must list findings or state NONE"
  exit 1
fi

echo "GATE PASS: audit report present, zero blockers"
exit 0
