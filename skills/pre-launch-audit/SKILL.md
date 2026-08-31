---
name: pre-launch-audit
description: Gate pack — final audit task; produces nightsmith-audit.md and verify.sh fails on any blocker.
applies_to: gate
---

# Pre-Launch Audit (gate pack)

You are the FINAL task of a run: audit what the run built, in this repo, and
write the findings to `nightsmith-audit.md` at the repo root. The run only
completes if your report exists and contains **zero blockers**.

## Audit axes

Work through each axis against the code the run touched (see plan.md and
recent commits), not the whole world:

1. **Correctness** — do the new behaviors match their task outcomes? Run the
   full test/check suite; run each task's verify command. Any red check that
   a task claimed green is a BLOCKER.
2. **Regressions** — did the run break anything that worked before? Build,
   lint, and the full suite must pass. A broken build is a BLOCKER.
3. **Secrets & safety** — grep the diff for credentials, tokens, private
   keys, hardcoded URLs with auth. Any committed secret is a BLOCKER.
4. **Scope honesty** — does the diff stay within what the plan's tasks
   declared? Undeclared changes to CI, git config, or dependency manifests
   are a BLOCKER unless a task's outcome required them.
5. **Loose ends** — TODOs introduced by the run, debug prints, dead files,
   scratch artifacts. These are WARNINGS, not blockers, unless user-facing.

## Report format (nightsmith-audit.md)

```markdown
# nightsmith pre-launch audit

- date: <iso date>
- scope: <branch / tasks audited>

## Blockers
NONE            <-- literally the word NONE when there are no blockers,
                    otherwise one "- [BLOCKER] ..." line per finding

## Warnings
- [WARN] ...    <-- or NONE

## Checks run
- <command>: <exit code / one-line result>
```

Keep it factual: every finding cites a file/line or a command + exit code.
The word BLOCKER must not appear in the Blockers section unless a real
blocker exists — verify.sh greps for it.
