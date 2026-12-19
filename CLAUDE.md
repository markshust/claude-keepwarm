# claude-keepwarm

A Claude Code mod (a plugin with a TypeScript hooks module) that keeps a session's prompt cache warm while the person is away, by sending a tiny request just before the cache expires. It decides by itself when to stop, so the person never has to answer a question or do any math.

## Feature Development

For any feature or change beyond a simple fix, use the `hcf:plan-create` skill to trigger the autonomous development workflow. Never use Claude Code's built-in plan mode. After writing a plan, ask the user if they want to execute it, and provide the command to run it later with the `hcf:plan-orchestrate` skill.

Use this workflow for: new features, multi-file changes, anything requiring multiple steps or tests.

Skip for: quick bug fixes, single-line changes, questions, documentation. When skipped, still ensure appropriate tests exist for any added functionality.

## Tech Stack

- **Language**: TypeScript (ES modules), run by the Claude Code mod engine. No Node, no DOM, no npm dependencies.
- **Framework**: Claude Code mod API (`import type { Register } from 'claude-code'`)
- **Testing**: `claude plugin test` with `claude-code/testing` (`test`, `expect`, `mock`)
- **Linting**: `claude plugin validate` (manifest, module and type errors)

## Core Principles

- No prompts. The mod never asks the person anything. It decides from measured figures.
- No assumptions. Cache lifetime, expiry time and context size come from the engine (`$.session.usage().promptCache`); what a ping cost comes from the ping's own `usage`.
- Bounded loss. The mod never spends more on pings than a fixed share of what one cold restart costs.
- A ping must be a pure cache read. If a ping reports a cache miss, the mod stops.
- The mod must never break or slow a session: every hook passes through on error, and it does nothing in headless runs.

## Project Structure

- `.claude-plugin/plugin.json` - manifest and `userConfig` options
- `hooks/hooks.json` - names the hooks module
- `hooks/register.ts` - the hooks module, wiring only; `hooks/*.ts` for pure helpers
- `hooks/*.test.ts` - tests, beside the code they cover
- `types/index.d.ts` - `$.state` type contract
- `docs/mod-api/` - local copy of the mod API types, reference and examples (git-ignored)

## Commands

```bash
# Run tests
claude plugin test .

# Validate manifest, module and types
claude plugin validate .

# Try it in a session
claude --plugin-dir ~/Sites/claude-keepwarm
```

## Key Rules

- Look up the mod API in `docs/mod-api/claude-code.d.ts` (grep for the event or type name) and `docs/mod-api/reference.md`. Do not guess event names or shapes.
- No `import()`, no Node built-ins.
- Policy (when to ping, when to stop, what was saved) is pure functions with no `$`, tested with plain numbers.
- Only one timer is armed at a time. Cancel it before arming another.
- `claude plugin validate .` must report no TypeScript errors before a task is done. README, LICENSE and icon warnings from the plugin directory checks are not errors here.

## Detailed Configuration

Project configuration files are in `.claude/`:
- `architecture.md` - Technical patterns and structure
- `testing.md` - Test configuration and commands
- `code-standards.md` - Coding conventions
