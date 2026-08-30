# nightsmith

**The overnight dev team for solo developers who own a cheap Linux box and a
model subscription.**

Point nightsmith at your repos in the evening. It analyzes them, drafts a plan
of small verifiable tasks, executes each in a fresh isolated session gated on
its own verification command, and finishes by opening pull requests — with
evidence and an honest cost line in every PR body — that wait for your morning
review. **It never merges.**

> ⚠️ **Status: Wave 0 (pre-alpha).** The name is locked (`nightsmith`), the
> core loop runs against a scripted test provider, and nothing here is ready
> for real use yet. Watch the repo if you want to follow the build.

## Why nightsmith

1. **Honest cost/quota accounting** — a per-task token ledger; subscription
   runs report API-equivalent value and quota consumed, never "$0".
2. **Real verification gating** — tasks complete because their check passes,
   not because the agent says so; proof ships in the PR body.
3. **Subscription-compliant dual auth** — orchestrates the official vendor
   CLIs you are already logged into (or API keys). No token handling, ever.
4. **It produces the plan** — repo analysis → verifiable tasks, where
   competitors assume you arrive with a plan.

## Architecture (planned)

Single CLI: `nightsmith plan • queue • run • status • report • skills •
providers • doctor • stop`. No SaaS, no desktop app, no daemon. Plain Ubuntu
VPS + git.

Planner → Queue/State machine → Executor (fresh session per task, git
worktree) → Verifier (separate session) → PR layer (`gh`). Cross-cutting:
skill loader, cost meter, provider adapters.

## Development

```sh
npm install
npm test        # vitest
npm run lint
npm run build
```

Wave 0 ships the `ProviderAdapter` interface, a `FakeProvider` test double
(scripted transcripts/usage, can fail N times on command), and a minimal
runner with 3-strikes retries and a consecutive-failure circuit breaker —
all proven by the test suite.

## License

MIT
