# Authoring a nightsmith skill pack

A skill pack teaches nightsmith's sessions a method. It is a folder with one
required file. Budget: **20 minutes** for your first pack.

## 1. Make the folder (2 min)

```
my-pack/
└── SKILL.md        # required
    scripts/        # optional helper scripts your pack references
    verify.sh       # required ONLY for gate packs
```

Put it in `~/.config/nightsmith/skills/` (user packs) — bundled packs live in
the repo's `skills/`.

## 2. Write the frontmatter (3 min)

```markdown
---
name: my-pack                    # [a-z0-9-], unique across your packs
description: One line saying what method this teaches and when it applies.
applies_to: executor             # planner | executor | verifier | gate
stack_match: ["node*", "python"] # optional; omit = applies to every stack
---
```

`applies_to` decides which session type gets your pack injected:

| role     | the session that…                                      |
|----------|--------------------------------------------------------|
| planner  | analyzes the repo and writes plan.md                   |
| executor | implements one task                                    |
| verifier | (reserved) interprets verification results             |
| gate     | runs as the final audit task; MUST ship a `verify.sh`  |

## 3. Write the body (10 min)

The body is markdown injected verbatim into the session prompt. What works:

- **Numbered rules, imperative voice.** "Run the verify command before
  finishing." — not "it might be good to…".
- **Concrete commands over prose.** Show the exact invocation.
- **State the failure behavior.** What should the agent do when it can't
  comply? (Usually: say so plainly.)
- **Stay under ~60 lines.** Packs compete for context with the actual task.

What doesn't: restating what nightsmith already enforces (verify gating,
no-commit rules), secrets or absolute paths from your machine, and
"be careful"-grade advice with no actionable content.

## 4. Gate packs: verify.sh (5 min)

A gate pack's `verify.sh` runs in the TARGET REPO root and decides the gate:
exit 0 = pass, nonzero = fail, stdout explains why. Typical shape: check the
report artifact your SKILL.md tells the agent to produce, and grep it for
blocker markers. See `skills/pre-launch-audit/verify.sh` for the reference.

## 5. Check it loads

```sh
nightsmith skills            # or, until the CLI ships:
node -e "console.log(require('nightsmith').loadSkillPack('my-pack'))"
```

A malformed pack fails loudly with the exact problem (missing frontmatter,
bad applies_to, gate without verify.sh, duplicate name).

## Trust model — read this

Packs are prompt-level instructions handed to an agent with write access to
a repo. nightsmith shows a skim-before-trust warning the first time a pack is
used, but the real control is you: **read any third-party pack's SKILL.md and
scripts before installing it**, the same way you'd read a shell script before
piping it to bash.
