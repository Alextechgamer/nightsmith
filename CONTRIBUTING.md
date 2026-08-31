# Contributing to nightsmith

Thanks for looking. Two contribution paths are deliberately easy — start
with one of these.

## 🍯 Honeypot 1: a new provider adapter (one file + one pricing entry)

Each provider is a single adapter file implementing `ProviderAdapter`
(`src/core/types.ts`):

```ts
interface ProviderAdapter {
  id: string; displayName: string;
  authMode: "cli-subscription" | "api-key";
  preflight(): Promise<PreflightResult>;   // installed? logged in?
  runTask(spec: TaskSpec, ctx: RunCtx): Promise<TaskRunResult>;
  pricing(): PricingTable;
}
```

Recipe (see `src/providers/claude-cli.ts` as the reference):

1. `src/providers/<name>-cli.ts` (or `-api.ts`): spawn the official binary
   headlessly, parse usage from its structured output. **Usage parse failure
   must degrade to `estimated: true`, never crash and never silently
   under-report.**
2. `pricing/<name>.toml`: per-model $/Mtok rates (schema 1), with a
   `default` fallback entry. Cite the vendor pricing page in the PR and the
   date you checked it.
3. A `STATUS.md` section quoting the provider's CURRENT written policy on
   subscription automation, verified on the PR date (see the standing rule
   at the top of STATUS.md).
4. Tests: usage parsing from a captured real output payload (fixture),
   the estimate fallback path, and preflight failure modes.

Hard rules: no credential handling (the vendor binary owns login), no merge
capability, transcripts written under the state dir.

## 🍯 Honeypot 2: a skill pack (20-minute path)

Read `SKILL-AUTHORING.md`, copy the shape of `skills/autonomous-loop/`, and
ship a pack for a stack or method you know. Gate packs must include a
`verify.sh`. Packs are reviewed like code — they are prompt-level
instructions, so clarity and safety beat cleverness.

## Seeded good first issues

1. A pricing-table entry for a model we don't list yet (cite the source)
2. The webhook notification stub (fire run-report JSON at a URL) — then
   Discord / ntfy / Telegram adapters on top of it
3. A skill pack for a named stack (e.g. django, rails, embedded C)
4. `nightsmith doctor` — surface the existing adapter/autonomous preflight
   checks as a CLI command with good diagnostics
5. A FakeProvider failure-mode fixture + test we don't cover yet

## Ground rules (enforced by CI and review)

- **Verification evidence in the PR.** This project opens PRs with verify
  output in the body; yours should meet the same bar — paste the test run.
- **No merge codepath.** `tests/no-merge.spec.ts` greps every source file.
  Don't fight it; it's the product's central promise.
- **Zero secrets in-tree.** gitleaks runs in CI; config references env-var
  names, never values.
- **Honest accounting.** Anything that touches usage/cost must disclose
  estimates and never report subscription usage as free.
- `npm run lint && npm run typecheck && npm test` green on Node 22.

## Dev setup

```sh
git clone https://github.com/Alextechgamer/nightsmith
cd nightsmith && npm install
npm test            # 98 tests, all offline (FakeProvider)
npm run build
node scripts/wave2-exit.mjs   # optional: live end-to-end (needs claude CLI)
```

The `scripts/wave*-exit.mjs` files are live acceptance checks against the
real Claude CLI — they spend real quota, so they are not part of `npm test`.
