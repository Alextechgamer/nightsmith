# Provider auth policy status

nightsmith's viability depends on provider policy. This file tracks, per
provider, what the written policy says about the auth modes nightsmith uses —
with primary sources and a **verified-on date**. Re-verify before relying on
it; policy whiplash is failure mode #1 in plan.md.

> Standing rule: any public nightsmith artifact citing a policy must
> re-verify the primary source at writing time. PRs updating this file must
> quote the primary source, not press coverage.

## Claude (Anthropic) — verified 2026-08-30

Primary sources:
- Claude Code legal & compliance: https://code.claude.com/docs/en/legal-and-compliance
- Consumer Terms: https://www.anthropic.com/legal/consumer-terms
- Headless mode docs: https://code.claude.com/docs/en/headless

What the written policy says (as of the verified date):

- **OAuth (subscription) authentication** "is intended exclusively for
  purchasers of Claude Free, Pro, Max, Team, and Enterprise subscription
  plans and is designed to support ordinary use of Claude Code and other
  native Anthropic applications."
- **Developers building products** "should use API key authentication…
  Anthropic does not permit third-party developers to offer Claude.ai login
  into their own applications, or to route requests through Free, Pro, or
  Max plan credentials on behalf of their users. Moreover, developers may
  not collect, store, or intermediate Claude.ai credentials or session
  tokens."
- **Usage limits** "assume ordinary, individual usage of Claude Code and
  the Agent SDK."
- Headless mode (`claude -p`) is a documented, official feature of the CLI.

How nightsmith maps onto that:

| Policy line | nightsmith behavior |
|---|---|
| No third-party Claude.ai login | nightsmith has no login flow at all; the user logs into the official CLI themselves, once, on their own machine |
| No routing through Pro/Max credentials *on behalf of users* | nightsmith is a local tool the subscriber runs under their own account, for themselves — it never proxies anyone else's usage |
| No collecting/storing/intermediating credentials or session tokens | nightsmith spawns the unmodified official binary and never reads, copies, or transports any credential (grep the source: no keychain/credentials access exists) |
| Limits assume ordinary individual usage | overnight runs are still bounded, capped, individual usage — but heavy automation is exactly what "ordinary" language exists to hedge against; see the risk note |

**Risk note (honest):** the enforcement history (third-party harnesses cut
off from subscription billing in April 2026) shows Anthropic acts on the
client, not just the account. nightsmith drives the *official, unmodified*
client, which is the documented automation surface — but "ordinary,
individual usage" is elastic language, and a future policy change could
narrow it. That is why every adapter is one config line away from
`api-key` mode, and why the ledger reports API-equivalent value: if a
forced migration happens, the user already knows what their usage costs.

## Codex (OpenAI) — placeholder, v0.2

Not shipped yet. Before the Codex adapter lands, this section must cite
OpenAI's current terms on Codex CLI subscription usage and headless/`exec`
automation, verified on the date the adapter PR is opened.

## Gemini (Google) — placeholder, roadmap

Same rule as above.
