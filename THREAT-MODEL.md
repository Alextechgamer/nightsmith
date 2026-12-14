# nightsmith threat model

nightsmith hands an LLM agent write access to your repository and runs it
while you sleep. That sentence should make you want a threat model. This is
it — what can go wrong, what nightsmith does about it, and what remains YOUR
job.

## Assets

1. Your repository (code, history, CI configuration)
2. Your credentials (provider login, GitHub token, anything in env/keyring)
3. Your money/quota (API spend or subscription rate limits)
4. Your machine (the VPS nightsmith runs on)
5. Your review attention (a PR you'll read at 7am with coffee)

## Trust boundaries

```
 you ──approves plan──▶ nightsmith loop ──spawns──▶ official provider CLI
                             │                            │
                             ├──spawns──▶ verifier shell  │ (has repo write
                             │            (runs verify)   │  access + tools)
                             └──calls───▶ gh (opens PRs)  ▼
                                                    the model's output
```

The model's output is UNTRUSTED. Everything downstream of it — file writes,
claimed success, generated plans — is treated as adversarial until verified.

## Threats and mitigations

### T1: The agent claims success without doing the work
**Mitigation (core design):** verification runs in a separate session the
executor cannot influence; a task completes only when its verify command
exits 0. Post-commit re-verify catches commit-time regressions. Verify
output ships in the PR body so the human sees the actual evidence.

### T2: The agent modifies things it shouldn't
**Mitigations:** preserve-behavior tasks enforce a declared-paths diff scope;
work happens on a dedicated branch, never main (`assertNotProtected`);
commit-per-task keeps every change inspectable and revertable; protected-path
rules ship in the executor skill pack. **Residual risk:** a hostile-enough
model could still write bad code inside allowed paths — that is what PR
review (T5) is for.

### T3: Credential theft / leakage
**Mitigations:** nightsmith has no credential code at all — no login flow,
no token storage, no keychain access (grep the source). CLI auth lives
inside the vendor's own binary. API keys are read from env by the CLI child
process, never written to disk or logs by nightsmith. Config stores env-var
NAMES, not values. CI runs gitleaks from commit one.
**Your job:** don't put secrets in the repo the agent works on; the agent
can read anything the repo can.

### T4: Runaway spend / quota burn
**Mitigations:** fail-closed caps — autonomous mode refuses to start without
a finite positive run cap (a planner-only cap does not bound executors) or
with that cap already spent, and remaining spend is checked before every
session; the planner has its own smaller cap; iteration caps and
circuit breakers bound retries; every session (including planning) is
metered to a crash-safe JSONL ledger; halt always produces a full report.

### T5: You merge bad code half-asleep
**Mitigations:** nightsmith NEVER merges — the capability is absent and a
grep-able test keeps it absent. PR bodies carry evidence (verify output,
diff stat, cost) so review is informed. **Your job:** actually read the PR.
The morning review is a feature, not friction.

### T6: Prompt injection via repo contents or skill packs
A README, test fixture, or third-party skill pack can contain adversarial
instructions the model may follow.
**Mitigations:** skill packs show a skim-before-trust warning and the
authoring doc tells users to read packs like shell scripts; verification is
outside the model's control, so injected instructions can't fake a green
check; the no-merge invariant caps the blast radius at "a PR you then
reject."
**Residual risk:** injection can waste your quota (the caps bound it) and
produce hostile PRs (review catches them). Do not point nightsmith at repos
containing content you wouldn't paste into a model prompt.

### T7: Malicious verify commands in a generated plan
The planner writes shell commands that nightsmith will execute.
**Mitigation:** the plan-approval checkpoint exists precisely here — in
checkpoint mode a human reads every verify line before anything runs.
`--autonomous` skips that human gate on YOUR OWN plan only after preflight
(ownership check, caps). **Residual risk:** autonomous mode on a repo whose
contents you don't control transfers plan-injection risk to execution; the
ownership preflight refuses repos you can't write to, which is a proxy for
"repos you answer for."

### T8: The sandbox VPS itself is compromised
Out of scope: nightsmith is not a sandbox. It runs plain processes by
default (`--container` wraps sessions in podman when you want isolation).
Treat the box as having the same trust level as the repos + credentials on
it. A $5 VPS dedicated to nightsmith and disposable repos is the intended
deployment shape.

## What nightsmith deliberately does NOT do

- Store, proxy, or refresh provider credentials (policy + security)
- Merge PRs (irreversibility)
- Run as a daemon with ambient authority (the human starts runs)
- Execute on repos the gh user lacks write permission to (autonomous mode)

## Reporting

Found a hole in this model? Open a GitHub issue with the `security` label —
or, for anything exploitable, email the maintainer (see repo profile) before
posting details publicly.
