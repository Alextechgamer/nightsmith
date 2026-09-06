# nightsmith — required fixes

**Repo:** `/home/alex/workspace/nightsmith` → `Alextechgamer/nightsmith` public  
**Local:** `nightsmith/dogfood-mtgjg02d` clean, **3 ahead** of `origin/main`  
**`origin/main`:** `e95bc8f` Wave 7 webhook stub (2026-08-30)

**Verdict:** public main is an honest pre-alpha **library**. Do not ship local dogfood as if it were main.

Never merges. Honest cost. Owner prefers Hermes over remaking night-shift — this is still the overnight pattern, not a Tillpress SKU.

---

## Do not do

- Merge dogfood to `main` from an audit/fix chat
- Claim `nightsmith doctor` or a full CLI surface (README: CLI is the next milestone)
- Claim webhook/notify exists **on public main** (local has `src/core/notify.ts`; `origin/main` file tree did not list `notify`)
- Hardcode wave status in skills; derive from `plan.md` + git
- Silent $0 cost rows

---

## High

### H1 — README vs local dogfood · keep split
Public README: never merges; pre-alpha; 98 tests; CLI next.  
`nightsmith-audit.md` (2026-08-30): no blockers; webhook/doctor were docs-only then; CONTRIBUTING was corrected to to-be-built.

**Fix:** when Wave 7 notify actually lands on main, update CONTRIBUTING/README in that PR — not before. Until then, do not talk about notify as shipped.

### H2 — Audit file is stale on webhook
`nightsmith-audit.md` warned webhook was 0 hits in src. Local dogfood now has `src/core/notify.ts`. **Do not silently edit the old audit.** If you re-audit, add a dated corrections block at the top.

---

## Next action

Keep dogfood off main until a Wave exit. No money-queue work.
