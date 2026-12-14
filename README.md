# nightsmith

**The overnight dev team for solo developers who own a cheap Linux box and a
model subscription.**

Point nightsmith at your repos in the evening. It analyzes them, drafts a
plan of small verifiable tasks, executes each in a fresh isolated session
gated on its own verification command, and finishes by opening pull
requests — with evidence and an honest cost line in every PR body — that
wait for your morning review. **It never merges.**

> ⚠️ **Status: pre-alpha, core engine complete.** The loop engine, Claude
> adapters, cost meter, planner, PR layer, and skill packs all work and are
> tested (98 tests + live acceptance runs). The `nightsmith` CLI command
> surface is the next milestone; today the engine is driven as a library.
> Watch the repo to follow the build.

## Why nightsmith

1. **Honest cost/quota accounting.** Every session — including planning —
   lands in a per-task token ledger. Subscription runs report API-equivalent
   value and quota consumed, never "$0". When usage can't be parsed, the row
   is marked *estimated* and disclosed, never silently dropped.
2. **Real verification gating.** A task completes because its verify command
   exits 0 in a separate verifier session — not because the agent says so.
   The proof (command, exit code, output) ships in the PR body.
3. **Subscription-compliant dual auth.** nightsmith orchestrates the
   official vendor CLI you're already logged into (or an API key). It has no
   login flow, stores no tokens, and never touches credentials — the
   unmodified vendor binary owns auth. See [STATUS.md](STATUS.md) for the
   current policy picture with primary sources.
4. **It produces the plan.** Manifest-driven repo analysis generates typed,
   verifiable tasks — where competitors assume you arrive with a plan.

## How it works

```
evening                                             morning
  │                                                   │
  ▼                                                   ▼
plan ──▶ approve ──▶ run ─┬─▶ task session (fresh) ──▶ PRs with evidence
 (repo analysis →  (you,  │     │                       + cost lines
  typed tasks,     once)  │     ▼                       waiting for review
  linted)                 │  verify session (separate)
                          │     │ pass → commit → next
                          │     │ fail → retry (3 strikes)
                          └── circuit breakers, caps, kill switch
```

Every task carries a type with enforced red-check semantics:

| type | pre-run | post-run |
|---|---|---|
| `new-behavior` | verify must FAIL (else the task bounces) | verify must PASS |
| `preserve-behavior` | verify must PASS | verify must PASS + diff confined to declared paths |
| `bootstrap-check` | — | the new check runs and passes |
| `gate` | — | audit report exists with zero blockers |

## Safety (all default-on)

- Dedicated `nightsmith/<run-id>` branch in your repo — never main
- PR-only output; the merge capability is **absent from the codebase** and
  a grep-able test keeps it that way
- Fail-closed caps: no finite positive run cap (`runUSD`) ⇒ autonomous mode
  refuses to start (a planner-only cap is not enough); remaining spend is
  checked before every session; the planner has its own smaller cap
- Clean-tree preflight: autonomous mode refuses a dirty working tree; an
  attempt that doesn't verify is rolled back, and only commits backed by
  passing verification are pushed
- 3-strikes per task + consecutive-failure circuit breakers + iteration cap
- Kill switch (`stop` sentinel) checked between tasks and attempts
- Ownership preflight: autonomous mode refuses repos you can't write to
- Zero secrets in-tree; gitleaks in CI from commit one

Read the full [THREAT-MODEL.md](THREAT-MODEL.md) — it's short and honest
about residual risk.

## Skill packs

Reusable method documents injected into planner/executor/gate sessions.
Three ship bundled: `autonomous-loop` (executor discipline),
`project-skill-template` (planner heuristics), `pre-launch-audit` (final
gate task that fails the run on any blocker). Author your own in ~20
minutes: [SKILL-AUTHORING.md](SKILL-AUTHORING.md).

## Development

```sh
npm install
npm test          # full suite, offline (FakeProvider)
npm run build
```

Live acceptance checks (spend real quota, need a logged-in `claude` CLI):

```sh
node scripts/wave2-exit.mjs   # real 1-task run; ledger matches CLI usage
node scripts/wave3-exit.mjs   # real planner on two sample repos
node scripts/wave4-exit.mjs   # real autonomous run → opens a PR
node scripts/wave5-exit.mjs   # real gate task driven by a skill pack
```

Contributing: two deliberately easy paths (provider adapter, skill pack) —
see [CONTRIBUTING.md](CONTRIBUTING.md).

## Scope

**Out of scope forever:** merging PRs, hosted SaaS, storing provider
credentials. **Roadmap:** CLI command surface, Codex adapter, multi-repo
runs, notification adapters, read-only web dashboard.

## License

MIT
