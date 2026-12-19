# Testing Configuration

## Test Framework
`claude plugin test`, the Claude Code mod test runner. Tests import `test`, `expect` and `mock` from `claude-code/testing`.

## TDD Methodology

Each task follows strict Red → Green → Refactor:

1. Write failing test for one requirement
2. Write minimum code to pass
3. Refactor while tests stay green
4. Repeat for next requirement
5. Commit when task complete

## Commands
```bash
# Run all tests (the runner has no separate parallel mode)
claude plugin test .

# Type and manifest check (run after tests)
claude plugin validate .
```

There is no single-file flag confirmed for the runner: run the whole suite. It finishes in well under a second.

## Parallel Execution
- Not supported as a separate command. Use `claude plugin test .`.

## Test File Locations
- All tests: `hooks/*.test.ts`, beside the module they cover

## Coverage Requirements
- No coverage tool is available for mods. Every behaviour in a task's requirement list has a test.
- New code must have tests.

## Test Naming Convention
- Test files: `{module}.test.ts`
- Test names: a plain sentence about behaviour, e.g. `test('it stops after the ping budget is spent', ...)`

## How a test works

A test body is `async ($, on) => { ... }`. Nothing sits beneath the mod in a test, so each `on(...)` in the test stands for the engine and must answer the calls the mod makes. A call on `$` is answered `{ value }`; an event is answered by its own result shape. A call the mod makes that no test hook answers fails the test, naming the event: add a hook for it.

This shape was run and passed on Claude Code 2.1.353 (for a different mod):

```ts
import { expect, test } from 'claude-code/testing'

test('consult posts to the API', { options: { apiKey: 'test-key' } }, async ($, on) => {
  let sent: any
  on('tool.register', () => ({ value: { tool: 'mcp__claude-advisor__consult' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('http.fetch', (_, e) => {
    sent = e
    return { value: { status: 200, ok: true, headers: {}, text: '{}' } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.run({ tool: 'mcp__claude-advisor__consult', question: 'ok?' } as any)

  expect(sent.url).toBe('https://api.anthropic.com/v1/messages')
})
```

For this mod, tests fake `session.usage` (the prompt cache record), `model.fork` (the ping and its usage), `ui.status`, `ui.log`, `command.register` and the clock.

- **Clock**: use the kit's mocked clock (`mock.clock`, type `MockClock` in `docs/mod-api/claude-code.d.ts`): `now()`, `advance(ms)`, `set(ms)`, `settle()`. `advance` resolves each `$.clock.after`/`every`/`sleep` due on the way, in order. Read the `mock` typings before writing the first timer test; this part is from the typings and has not been run here.
- `{ options: {...} }` as the second argument supplies the mod's `userConfig` values.
- Put the engine fakes in one helper per test file so a later task adds its fakes in one place.
- Never make a real model call in a test.
- More examples: `docs/mod-api/examples/pane.test.tsx.txt`, `menu.test.tsx.txt`. They test other mods, so they fail against this one. The runner picks up every `*.test.ts(x)` under the repo, git-ignored files included: after refreshing `docs/mod-api/`, add `.txt` to its test files again.
