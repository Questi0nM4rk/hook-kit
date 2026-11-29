<div align="center">

# `hook-kit`

**A TypeScript library that compiles command-gating rules into one `hk` binary, used in place of `bash -c` by AI agents, humans or CI scripts.**

[![npm](https://img.shields.io/npm/v/@questi0nm4rk/hook-kit?color=cb3837&label=npm)](https://www.npmjs.com/package/@questi0nm4rk/hook-kit)
[![CI](https://github.com/Questi0nM4rk/hook-kit/actions/workflows/test.yml/badge.svg)](https://github.com/Questi0nM4rk/hook-kit/actions/workflows/test.yml)
[![tests](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/Questi0nM4rk/hook-kit/badges/tests.json&style=flat-square)](https://github.com/Questi0nM4rk/hook-kit/actions/workflows/test.yml)
[![license](https://img.shields.io/github/license/Questi0nM4rk/hook-kit?color=blue)](./LICENSE)

</div>

A rule in TypeScript:

```typescript
import { createModule, cmd } from "@questi0nm4rk/hook-kit";

export default [
  createModule(
    { id: "force-push", name: "Block force push", events: ["PreToolUse"], matchers: ["Bash"] },
    [cmd("git", "push").withFlag("--force").withoutFlag("--force-with-lease")
      .deny("Use --force-with-lease, not raw --force")],
  ),
];
```

The compiled binary, run in place of `bash -c`:

```text
$ hk -c "git push --force origin main"
[hook-kit] denied: Use --force-with-lease, not raw --force      (stderr, exit 2)
$ hk -c "echo hello"
hello
```

## Why it exists

Hooks are usually written for one harness, such as the `hooks.json` of Claude Code, so the same gating logic is copied to every place that runs commands.
Agents also reach shell commands through paths a harness hook does not see, such as `sudo`, `bash -c "..."` and `curl | bash`.
hook-kit gates at the one channel every caller shares, the shell command string, and parses it with a real shell parser instead of regexes.
It refuses to be a sandbox or a security boundary, it denies when its own code breaks (you can configure that), and it asks when it cannot tell what a command does.
It would have no reason to exist if harnesses gave every caller one shared, parsed command gate.

## Quickstart

Requires Bun 1.2+ (`engines`).

```bash
git clone https://github.com/Questi0nM4rk/hook-kit && cd hook-kit && bun install
```

```bash
(cd examples/ai-guardrails && bun install && bun run build:hk) && examples/ai-guardrails/dist/hk -c "git push --force origin main"
# [git-force-push] needs review: git push --force (use --force-with-lease)
# exit code 1
```

```bash
bun run test
# the pass/fail summary ends with `0 fail`
```

The example rules ask for review (exit 1) instead of deny (exit 2). The example builds against the published npm package, not your clone.

## How it works

```mermaid
flowchart LR
  A[caller: agent, human, CI] -->|"hk -c cmd"| B[hk binary]
  B --> C[shell-ast parse]
  C --> D[rule engine]
  D -->|no match| E[exec command]
  D -->|deny| F[stderr + exit 2]
  D -->|ask| G[exit 1, needs review]
```

The binary parses the command with [shell-ast](https://github.com/Questi0nM4rk/shell-ast) and runs your rules on the result.
A rule can deny, ask, warn, note or stay silent. Decisions go out as stdout, stderr and the exit code. There is no JSON protocol with the caller.

Everything here is deterministic. No part of hook-kit calls a model.

Two failure modes are different on purpose.
If hook-kit's own machinery fails, the command is denied and an `error` line goes to stderr (fail-closed). That covers a rule that throws, a state store or decision-log write that fails, a shell parser that breaks for a reason other than bad syntax, malformed harness input (for example Claude Code input without `transcript_path`) and an entrypoint that does not load. A guard that ends without an answer denies too: a rule whose promise never settles, an uncaught exception, an answer that cannot be written. One knob decides: `SecurityOptions.onInternalError` (`deny`, `ask` or `allow`, default `deny`), or `HOOK_KIT_ON_INTERNAL_ERROR` in the binary's environment; an invalid value is itself an internal error and denies. `HOOK_KIT_ON_INTERNAL_ERROR=allow` restores the old fail-open behaviour. The decision log records the engine-produced terminal with `reasonKind: "internal-error"`.
If hook-kit cannot tell what a command does, it never lets it pass in silence. That covers an unparsable command, a command name or a value a rule targets that is not a literal (`$CMD`, `$VAR`, `$(...)`), an opaque `bash -c "$X"` body, a script a shell reads from stdin that is not written in the command (`cat f | bash`) and nesting past the depth limit. A script that is written out is judged like the command itself, also when it sits in `bash -c '…'`, a here-document, a `find -exec` clause or an alias. What happens instead is the security profile, and `hook-kit build` makes you choose it with `--security`:

- `strict-deny` denies it. Use it for a guard where nobody should be asked, such as a check that must not be bypassed.
- `strict-but-asks` asks the person. Use it where hook-kit is the permission system and a person is present.

`setsVar("NAME")` fires on every spelling that puts `NAME` into a command's environment, and treats three things as cannot-verify: a declaration whose word is not a literal (`export $N=1`), a nameref to the variable, and allexport (`set -a`) followed by arithmetic or a sourced file.
A shell parser that fails to load denies everything under both. A library caller passes `security: STRICT_DENY` or `STRICT_BUT_ASKS` to `evaluate` or `run`.
One binary can hold the rules of several tools: `hook-kit build a/rules.ts b/rules.ts --out guard --adapter cc-tools --security strict-deny`.
The Claude Code adapter also passes events that have no tool (`Stop`, `SubagentStop`, `SessionStart`) to the modules that list them in `events`; a `deny` there exits 2 with the reason on stderr, which blocks the stop.
The shell `hk` binary never escalates: an `ask` prints `needs review` and exits 1, and the harness decides. Only the Claude Code adapter escalates to a listener. Rules that must never be bypassed belong in the harness's own deny list.
The known gaps are listed under Status.

### Harnesses

Claude Code's hook events and tool names (`PreToolUse`, `Bash`, `Write`, `Edit`, `Read`) are the vocabulary of every rule. A guard built with `--adapter cc-tools` reads such an event on stdin. Two thin adapters translate for harnesses where hook-kit is the permission system. Both run that same guard binary and have no dependencies:

| Harness | Load | deny | ask |
| --- | --- | --- | --- |
| OpenCode 2.x | `"plugins": [{ "package": "<hook-kit>/adapters/opencode", "options": { "guard": "dist/guard" } }]` in the project's `opencode.json` | the tool call fails with the reason | OpenCode's own permission prompt, with the reason |
| Pi | `.pi/extensions/hook-kit.ts` with `import { piGuard } from "<hook-kit>/adapters/pi/index.ts"; export default piGuard("dist/guard");` | the tool call is blocked with the reason | Pi's confirm dialog; a run without a dialog blocks |

The guard path is absolute or relative to the project directory. A missing guard, a guard that does not start and an answer nobody can read all deny. `opencode --auto` approves asks, hook-kit's included. With `HOOK_KIT_ASKPASS` set, the guard resolves an ask itself and the harness sees only allow or deny.
The OpenCode adapter is proven against a live OpenCode 2.3.2 run. The Pi adapter type-checks against Pi 1.7.0's `ExtensionAPI` and is unverified against a live Pi.

Decision log (experimental): set `HOOK_KIT_DECISION_LOG=/path/decisions.jsonl` and `hk` appends one JSON line per decision plus one `kind:"evaluation"` line per call with the final `allow`, `ask` or `deny`, so a dashboard can count allows.
The same sink is exported as `jsonlDecisionLog(path)` for library use. The line shapes are in [docs/SPEC.md](docs/SPEC.md) under Observability.

Used by [ai-guardrails](https://github.com/Questi0nM4rk/ai-guardrails).

More in [docs/architecture.md](docs/architecture.md) and [docs/guide.md](docs/guide.md).

## Numbers

[![tests](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/Questi0nM4rk/hook-kit/badges/tests.json&style=flat-square)](https://github.com/Questi0nM4rk/hook-kit/actions/workflows/test.yml)

| What | How to measure |
| --- | --- |
| Tests | `bun run test`, then read the summary |
| Test time | `time bun run test` |
| Source size | `scc src --no-cocomo` |
| `hk` binary | `bun run build:hk` in `examples/ai-guardrails`, then `ls -lh dist/hk` |
| Cost per `hk -c true` | `time` over 20 runs in a shell loop, divided by 20 |

Commits include agent-authored work under my identity; design, orchestration and review are mine.

## Status

- **Works:** shell-wrapper `hk` binary; `cmd`, `pipe` and `redirect` rules;
  `deny`, `ask`, `warning` and `note` decisions; state across invocations; escalation spool with a TUI listener; a testing SDK; a Claude Code adapter that passes `Edit`, `Write` and `Read` events to `path()` rules.
- **Experimental:** the escalation tree (`ask` forwarded up a chain of listeners). Adapters ship for Claude Code, OpenCode and Pi;
  [docs/ADAPTERS.md](docs/ADAPTERS.md) explains how to write one for another harness.
- **Known gaps:**
  - A bug in a rule or the state store denies the command (fail-closed, `onInternalError`); uncertainty about a command asks instead.
  - Only bash, POSIX and mksh parse; fish, nushell and PowerShell do not.
  - Each `hk` call costs the binary start time (see Numbers).
  - The binary is large because it embeds the Bun runtime.
  - Version `0.x` has no stability promise beyond [docs/STABILITY.md](docs/STABILITY.md).
  - Open friction is tracked in [docs/BUGS.md](docs/BUGS.md).

Reference: [guide](docs/guide.md), [architecture](docs/architecture.md), [comparison](docs/comparison.md), [development](docs/development.md),
[spec](docs/SPEC.md), [adapters](docs/ADAPTERS.md), [escalation](docs/ESCALATION.md), [state](docs/STATE.md), [changelog](CHANGELOG.md).

## License

MPL-2.0. Built on [shell-ast](https://github.com/Questi0nM4rk/shell-ast) (MPL-2.0), which wraps [mvdan/sh](https://github.com/mvdan/sh) (BSD-3).

Releases published before 2026-10-12 remain available under MIT.
