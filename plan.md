# nightsmith — Game Plan (v1.1, 2026-08-30)

Supersedes the 2026-08-30 research draft. Incorporates review decisions.
Intended use: this document IS the plan.md seed for the build agent.

---

## 0. Decisions locked (were open questions)

| # | Decision | Choice | Rationale |
|---|---|---|---|
| 1 | Language | **TypeScript** (Node 22, single package) | npm distribution is an OSS-program criterion (`npx <name>` is the adoption unlock); CLI-tool contributor pool; matches my product stack for native dogfooding. |
| 2 | v0.1 providers | **Claude only** (cli-subscription + api-key) | FakeProvider proves the abstraction in tests; Codex proves it publicly in v0.2. Ship small in a consolidating space. |
| 3 | Name | **RENAME — decided in Wave 0, before any code.** Working placeholder: `nightsmith`. | "night-shift" collides with Apple's display feature (SEO/Show HN searchability) and likely npm. Wave 0 task: collision-check a shortlist (npm, PyPI, GitHub, trademark quick-search) and lock one. Candidate directions: overnight/verified/PR word-space (e.g. "overwatch" is taken; think "graveyard", "thirdshift", "lightsout", "dawnpatrol" class — generate 10, check all). |
| 4 | Daemon | **Not in v0.1.** Human starts the run; docs include a systemd-timer example (docs, not code). | Smaller surface; scheduling is config, not product, at this stage. |
| 5 | Sandboxing | **Plain-process + protected-paths default; podman behind `--container`.** | Matches the $5-VPS positioning; heavy default contradicts the niche. |
| 6 | Hermes | **Keep as personal runtime until Wave 2 exit, then migrate my own overnight work onto nightsmith.** | Dogfooding the compliant path; "I moved my own system onto it" is the launch-post credibility line. |

Standing rule carried from review: **before any public artifact (README, blog,
Show HN) cites a policy date, ban, competitor stat, or price, re-verify the
primary source at writing time.** The research doc is a plan seed, not a
citation store.

---

## 1. Positioning (unchanged, confirmed by research)

**nightsmith is the overnight dev team for solo developers who own a cheap Linux box
and a model subscription.** Point it at your repos in the evening; it analyzes
them, drafts a plan of small verifiable tasks, executes each in a fresh
isolated session gated on its own verification command, and finishes by
opening pull requests — with evidence and an honest cost line in every PR
body — that wait for your morning review. It never merges.

Differentiators, in order of strength:
1. **Honest cost/quota accounting** — per-task token ledger; subscription runs
   report API-equivalent value + quota consumed, never "$0".
2. **Real verification gating** — tasks complete because their check passes,
   not because the agent says so; proof ships in the PR body.
3. **Subscription-compliant dual auth** — orchestrates the official vendor
   CLIs the user is already logged into (or API keys). No token handling,
   ever. Survives provider policy whiplash by construction.
4. **It produces the plan** — repo analysis → verifiable tasks, where
   competitors assume you arrive with a plan.

## 2. Architecture

Form factor: single CLI (`nightsmith`) — `plan • queue • run • status • report •
skills • providers • doctor • stop`. No SaaS, no desktop app, no daemon.
Plain Ubuntu VPS + git; tmux optional.

Components: Planner → Queue/State machine → Executor (fresh session per task,
git worktree) → Verifier (separate session, runs the verify command) → PR
layer (`gh`). Cross-cutting: Skill loader, Cost meter (ledger of usage events
from every session — including planner sessions), Provider adapters.

### 2.1 Provider adapters (dual auth)

```ts
interface ProviderAdapter {
  id: string; displayName: string;
  authMode: "cli-subscription" | "api-key";
  preflight(): Promise<PreflightResult>;   // installed? logged in? key valid?
  runTask(spec: TaskSpec, ctx: RunCtx): Promise<{
    transcriptRef: string;
    usage: { inputTokens: number; outputTokens: number; cacheTokens?: number;
             estimated: boolean };
    exitStatus: ExitStatus; artifacts: string[];
  }>;
  pricing(): PricingTable; // $/Mtok (api) | "subscription" + API-equiv rates
}
```

- CLI adapters shell out to the official binary headlessly
  (`claude -p --output-format stream-json` first; `codex exec --json` in
  v0.2), parse usage from structured output, never see credentials. Login is
  a one-time human step on the VPS, owned by the vendor tool.
- API adapters call the SDK with a key from env/keyring.
- New provider = one adapter file + one pricing entry (contributor honeypot).
- Usage parsing failure ⇒ ledger row `estimated: true` via tokenizer
  estimate; reports disclose it. Degrade honestly, never silently.

### 2.2 State (zero secrets in-repo)

- `~/.config/nightsmith/config.toml` — providers, defaults, caps (env-var
  references only, never values). User skill packs in
  `~/.config/nightsmith/skills/`.
- `~/.local/state/nightsmith/runs/<run-id>/` — JSONL usage ledger, transcripts,
  run report.
- In the target repo, work branch only: `plan.md` + `progress.md`
  (agent-readable, resumable, ride along in the PR). Nothing on main.
- Kill switch: `nightsmith stop <run>` writes a sentinel checked between tasks;
  SIGTERM-safe mid-task.

### 2.3 The plan format (revised: task-type taxonomy)

Every task in plan.md carries, enforced by a mechanical linter:

```yaml
- id: T7
  outcome: "POST /webhook validates signatures"
  type: new-behavior            # REQUIRED: new-behavior | preserve-behavior
                                #           | bootstrap-check | gate
  depends_on: [T3]
  verify: "pnpm vitest run tests/webhook.spec.ts"
```

**Red check semantics by type (the review fix):**
- `new-behavior`: verify command must FAIL before the task runs (red), PASS
  after (green). Verify that can't fail bounces to the planner.
- `preserve-behavior` (refactors): verify must PASS before AND after; the
  executor's diff is additionally checked to touch only declared paths.
- `bootstrap-check`: for repos with no test infra — the planner MUST generate
  one of these (smoke test / build / lint) as Wave 0 of its plan before any
  feature task unlocks. Its verify: the new check runs and passes.
- `gate`: invokes a gate-type skill pack (e.g. pre-launch-audit) as the final
  task; verify: the gate report exists and contains zero blockers.

A plan whose tasks lack a valid type or runnable verify is rejected at lint
time, before any session spins up.

### 2.4 Planner (revised: metered and capped)

Planning is not free and is not special: **the planner is a task in the
ledger like any other** — its sessions are metered, it has its own iteration
and spend/API-equivalent cap (separate, smaller default than the run cap),
and `nightsmith status` shows planning cost as a line item. On large repos the
planner works from manifests + tree + sampled files, not a full-repo read;
project-skill-template logic (read the ACTUAL dependency manifests) drives
stack detection. Planner output is a reviewable artifact; non-autonomous runs
pause at plan approval — that checkpoint is THE human touchpoint.

### 2.5 Autonomous-mode safety (all default-on)

Dedicated branch in a git worktree, never main. PR-only output — the merge
capability is absent from the codebase (grep-able test asserts no merge
codepath). Hard ceilings: max iterations, wall-clock, spend/API-equivalent
cap — **fail-closed: no cap configured ⇒ autonomous mode refuses to start.**
3-strikes per task + M-consecutive-failures circuit breakers. Protected-paths
list (`.git/config`, CI credential files, secret-pattern matches) the
executor cannot write. Preflight refuses autonomous mode on repos the user
doesn't own. Runaway halt = stop + full ledger report, so any incident is
explainable.

## 3. Feature set

**v0.1 (public from day one):**
- Claude adapter, both modes; `nightsmith plan <repo>` (single repo) → linted
  plan.md with typed, verifiable tasks; `nightsmith run [--task N | --all]`,
  verify-gated, resumable, kill switch; `--autonomous` → PRs via gh, never
  merges; checkpoint mode pauses at plan approval; full ledger + `status` +
  run report + caps; skill-pack loader with my three packs bundled
  (autonomous-loop = executor method, project-skill-template = planner
  heuristics, pre-launch-audit = gate task type); `nightsmith doctor` preflight;
  webhook notification stub (fires JSON at a URL — Telegram later is an
  adapter, not a rewrite); MIT, zero secrets in-tree, docs for strangers.

**v0.2–0.3:** Codex adapter (cli+api), Gemini/Antigravity adapter,
multi-repo runs, per-provider task routing, Telegram bot on the stub,
systemd-timer helper, community skill index.

**Roadmap:** read-only web dashboard, review-comment follow-up loop, further
adapters as headless stories mature. **Out of scope forever:** merging,
hosted SaaS, storing provider credentials.

## 4. Build waves (autonomous-loop method; ≤25 iterations/wave, 3-strikes,
work on `dev/wave-N`, plan.md+progress.md as state)

- **Wave 0 — Name + skeleton + fake agent.** Lock the name (shortlist of 10,
  collision-check npm/GitHub/trademark, decide); repo scaffold (TS, Node 22),
  CI with secret-scan from commit one, lint/test harness; **FakeProvider**
  (replays scripted transcripts/usage, can fail N times on command).
  *Exit: CI green; scripted 3-task plan runs end-to-end on FakeProvider
  including one task that fails twice then passes; name locked and README
  says it.*
- **Wave 1 — Loop engine.** plan.md parser + linter (taxonomy enforced),
  task state machine, verifier-as-separate-session, red check per §2.3
  semantics, circuit breakers, resumability, kill switch. All on
  FakeProvider. *Exit: suite covers pass/fail/retry/breaker/resume/kill AND
  all four task types' red-check paths; corrupting progress.md mid-run still
  resumes correctly.*
- **Wave 2 — Claude adapters + cost meter.** claude-cli + claude-api
  adapters, usage parsing (estimated:true fallback), ledger, versioned
  pricing table (`pricing/*.toml`), status/report, caps enforcement
  including the planner's own cap. *Exit: real 1-task run on a sandbox repo
  → ledger tokens match the CLI's own reported usage; a deliberately low
  cap halts cleanly; a deliberately low PLANNER cap halts planning cleanly.
  → I migrate my personal overnight runs onto nightsmith (decision #6).*
- **Wave 3 — Planner.** Manifest-driven repo analysis, plan generation with
  typed tasks, no-test-infra bootstrap path, plan-approval checkpoint,
  planner metering. *Exit: on two dissimilar sample repos (Node app, Python
  lib), 100% of generated tasks carry valid types + runnable verifies, red
  checks pass per-type, and the planning cost line appears in status.*
- **Wave 4 — PR layer + report.** Branch-per-logical-unit, PR bodies with
  task + verify output + cost line, run report. *Exit: autonomous run on a
  sandbox repo opens ≥1 PR whose body contains passing verification output
  and a cost line; the no-merge-codepath test exists and passes.*
- **Wave 5 — Skill packs.** Pack format (SKILL.md frontmatter: name,
  description, applies_to: planner|executor|verifier|gate, optional
  stack_match globs; optional scripts/, verify.sh), loader with
  skim-before-trust warning, my three packs adapted, SKILL-AUTHORING.md.
  *Exit: a run uses pre-launch-audit as its gate task; one outside tester
  authors a toy skill from the doc in under 20 minutes.*
- **Wave 6 — Hardening + docs + self-audit.** README for strangers,
  CONTRIBUTING (adapter + skill honeypots front-loaded), threat-model doc,
  STATUS.md tracking each provider's current auth policy, re-verify every
  public citation (standing rule), then run pre-launch-audit against nightsmith's
  own repo and fix blockers. *Exit: audit reports zero blockers.*
- **Wave 7 — Dogfood.** nightsmith, overnight on my VPS, builds one v0.2 feature
  (suggested: Telegram notifier on the stub) and opens the PR. *Exit: PR
  exists, CI green, merged by hand. Screenshot = the launch post.*

## 5. Community plan

CONTRIBUTING front-loads the honeypots: new provider adapter (one file +
pricing entry, template provided) and new skill pack (20-minute path,
SKILL-AUTHORING.md). PR template asks for verification evidence — the
project practices what it ships. Seeded good-first-issues: (1) pricing-table
entry for a named model; (2) Telegram notifier on the webhook stub — unless
Wave 7 took it, then Discord/ntfy; (3) a skill pack for a named stack;
(4) `nightsmith doctor` improvements; (5) FakeProvider failure-mode fixture +
test. Announce (post-Wave 7, with the dogfood screenshot): Show HN, r/ClaudeAI,
r/ClaudeCode, r/selfhosted, lobste.rs architecture write-up, X thread,
awesome-list PRs, and the "why '$0 — subscription' is a lie" cost-honesty
post. All announce copy re-verifies sources at writing time.

## 6. Failure modes

1. **Provider policy whiplash** → CLI-driver architecture; API-key mode one
   config line away; API-equivalent framing means a forced migration doesn't
   change the mental model; STATUS.md tracks policy.
2. **Verification theater** → separate verifier session, typed red checks,
   diff-scope check on preserve-behavior tasks, gate packs, raw verify
   output in PR bodies.
3. **No adoption** → ruthless niche, dogfood PR as proof, two contributor
   honeypots, OSS-program tie-in for motivation; kill scope creep with the
   project's own circuit-breaker discipline.
4. **Runaway run burns money/quota** → fail-closed caps (incl. planner cap),
   kill switch, halt-and-report, full ledger.
5. **Bus factor** → MIT, boring tech, small core, community-maintained
   growth surfaces (adapters, skills, pricing tables), no hosted component.

## 7. Sequencing with everything else

Run 11 (skills repo) lands FIRST — its packs are Wave 5's inputs and its
repo cross-links here. This build is overnight-capacity work only: the
Sep 15 launch sequence (LLC → license → LTD) outranks it the moment any
launch artifact arrives, and Wave exits are natural pause points. First
session = Wave 0.