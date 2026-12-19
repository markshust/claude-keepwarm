# Architecture

## Directory Structure
- `.claude-plugin/plugin.json` - manifest: name `keepwarm` (names starting `claude-` are refused), version, description, `userConfig`, `"types": "./types/index.d.ts"`
- `hooks/hooks.json` - `{ "modules": ["./register.ts"] }`
- `hooks/register.ts` - exports `register(on, options)`; wires hooks and the timer only
- `hooks/policy.ts` - pure: prices, ping budget, when to ping, hit or miss, tokens saved
- `hooks/format.ts` - pure: status text, return message, durations, clock times
- `hooks/*.test.ts` - tests
- `types/index.d.ts` - `$.state` type contract
- `docs/mod-api/` - git-ignored local copy of the mod API (`claude-code.d.ts`, `reference.md`, `examples/`)

## Patterns Used
- **Hooks module**: `on(event, matcher?, ($, e, next) => ...)`. Return without `next` to answer; `next(e)` to pass on.
- **Timer**: `$.clock.after(ms, fn)` returns something with `cancel()`. One timer at a time, held in a module variable; `every` stops at a reload, and module variables reset at a reload, so the timer is re-armed from `$.state` and the engine's cache record.
- **State**: counters that must survive a reload live in `$.state`, declared in `types/index.d.ts` (`interface PluginState { 'keepwarm': { ... } }`), written with `update(...)` from `'claude-code'`. See `docs/mod-api/examples/pane.tsx` and `pane-state.d.ts`.
- **Pure policy**: every decision is a function of plain numbers, so it is tested without the engine.

## Verified mod API facts (Claude Code 2.1.353)

Measured with a throwaway probe mod in a real one-turn session:
- `$.model.fork({ prompt })` runs one tool-less completion over the session's own transcript as the main thread last sent it. The probe's fork reported `cache_read_input_tokens: 54011`, `cache_creation_input_tokens: 4`, `input_tokens: 93`, `output_tokens: 4` right after a turn that had cached 54,012 tokens. So a ping is a cache read of the whole prefix and writes almost nothing.
- The session's cache writes had a one-hour lifetime: the turn's usage had `ephemeral_1h_input_tokens: 41980` and `ephemeral_5m_input_tokens: 0`.
- The fork result is `{ isAnswered, text, usage, effort }`, or `isAnswered: false` with `reason`: `nothing-to-fork` (before the first request, after `/clear`), `api-error`, `empty-reply` or `aborted`.

From the typings (read, not yet run):
- `$.session.usage()` has `promptCache` (`SessionPromptCache`): `isWarm`, `expiresAt` (in `$.clock.now()` milliseconds; absent when nothing is cached), `ttl` (`'5m' | '1h'`), `lastMissCauses`, `recacheTokens` (the tokens the next request caches again if the cache is cold; absent just after a compaction).
- `session.measure` fires with a matcher `{ changed: 'promptCache' }` when that record changes. The d.ts example near `expiresAt` arms a timer from it.
- `session.state` gives `status`: `busy`, `waiting` or `idle`. `$.session.info()` reads it at any time.
- `SessionRateLimit` has `kind` (`five_hour`, `seven_day`) and `percentUsed`. Find where it is read before using it.
- `ModelUsage` has `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`.
- Naming an `effort` on a fork can cost a cache write of the whole conversation on some models. Name none, and ask for haste in the prompt instead (see `ModelForkRequest` remarks).
- `$.ui.status(text)` sets the mod's status line entry (`undefined` clears it). `$.ui.log(text)` adds one dim transcript line that is not sent to the model.
- `$.command.register({ name, description })` in `session.start`; answered by `on('command.run', { command: name }, ...)` returning `{ text }`.

Checked in live sessions (2026-12-19, Opus 5.5):
- Built-in commands (`/effort`, `/usage`, `/clear`, ...) do not raise `prompt.submit`. They raise `command.run`, with the canonical name in `e.command` (`/cost` arrives as `usage`).
- Repeated pings read the whole prefix from cache (67,018 tokens) and wrote 0 to 4 tokens. A fork raises no main `turn.complete`.
- `$.session.model()` gives a name `readPrice` recognises as Opus 5.5.
- `/clear` raises `session.end`, then `session.load`. A `session.end` store write lands at `/exit`.

## Prices (Anthropic prompt caching docs)
Relative to the model's base input price: five-minute cache write 1.25, one-hour cache write 2, output 5 (all models). The cache read depends on the model: 0.025 on Fable and Mythos 5.1 and 5.2, 0.05 on Opus 5.5 and Sonnet 5.5, 0.1 on every other model (also the fallback for an unknown one). Checked 2026-12-19 at https://platform.claude.com/docs/en/about-claude/pricing. The session's model comes from `$.session.model()`. Source: https://platform.claude.com/docs/en/build-with-claude/prompt-caching (the pricing table has a footnote for per-model exceptions). Keep these as named constants in `policy.ts`.

## The decision rule
- `read` is the model's cache read price. A ping costs `read × C` (C = `recacheTokens`). A cold restart costs `(write − read) × C` more than a warm one, where `write` is 2 for a one-hour cache and 1.25 for five minutes.
- Break-even pings = `(write − read) / read`. One hour: 19 at a read price of 0.1, 39 at 0.05, 79 at 0.025. Five minutes: 11.5, 24, 49.
- The budget is a share of that: `floor(share × breakEven)`. At the default share of 0.25, on a one-hour cache: 4 pings at 0.1 (about 5 hours warm in total), 9 at 0.05 (about 10 hours), 19 at 0.025 (about 20 hours). On a five-minute cache: 2, 6, 12.
- Worst case, the person never returns: the pings spent `budget × read × C`, at most a quarter of one restart.

## Conventions
- One concern per file; tests beside the code.
- The mod loads from this repo with `claude --plugin-dir ~/Sites/claude-keepwarm`.
