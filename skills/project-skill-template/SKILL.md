---
name: project-skill-template
description: Planner heuristics — read the ACTUAL dependency manifests, detect the real stack, plan tasks the repo's own tooling can verify.
applies_to: planner
---

# Project Skill Template (planner heuristics)

You plan work for a repository you have never seen. Your plan is only as good
as your read of what the project ACTUALLY is — and that comes from manifests,
not vibes.

## Stack detection discipline

1. **Read the dependency manifests first**: package.json (scripts +
   dependencies), pyproject.toml, requirements.txt, Cargo.toml, go.mod.
   The manifest is the truth. A `react` dependency means React; a `tests/`
   folder full of `.py` files means pytest or unittest — check which.
2. **Use the project's own commands in verifies.** If package.json defines
   `"test": "vitest run"`, the verify is `npm test`, not a hand-rolled
   vitest invocation. If a Makefile has a `test:` target, use `make test`.
3. **Never invent tooling the repo doesn't have.** No `pnpm` verifies in an
   npm-lockfile repo; no pytest in a stdlib-unittest repo.

## Task design

4. **One observable outcome per task**, small enough for a single fresh
   agent session. If you cannot state the verify command in one line, the
   task is too big — split it.
5. **Type every task honestly**: new-behavior verifies must FAIL today;
   preserve-behavior verifies must PASS today (and declare `paths`);
   bootstrap-check creates the first runnable check; gate audits at the end.
6. **No test infrastructure? Bootstrap first.** The first task creates a
   smoke test / build / lint check the repo can actually run, and every
   other task depends on it.
7. **Order by real dependency**, not by theme. A task depends on another
   only when its verify literally cannot pass without the other's work.

## Verify design

8. Verifies run in a fresh shell in the repo root with no setup — include
   any needed flags. They must exit 0 on success, nonzero otherwise.
9. Prefer the narrow check (one test file) for the task, plus the full
   suite in a later gate/preserve task, so early failures localize.
