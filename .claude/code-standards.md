# Code Standards

## Style Guide
TypeScript, ES modules, in the style of the examples in `docs/mod-api/examples/`: no semicolons, single quotes, two-space indent, trailing commas.

## Linting
```bash
# Check manifest, module and types
claude plugin validate .
```

There is no auto-fixer. Fix what it reports by hand.

## Pre-commit Checks
- `claude plugin test .` passes
- `claude plugin validate .` reports no TypeScript errors (plugin-directory warnings about README, LICENSE and icon don't count)

## Naming Conventions
- Types and interfaces: PascalCase
- Functions and variables: camelCase
- Constants: SCREAMING_SNAKE_CASE
- Booleans: `is`/`has` prefix
- Files: kebab-case `.ts`; tests `{module}.test.ts`

## Rules
- Avoid `any` in module code; narrow tool input with a small type guard. `as any` is acceptable in tests where the engine's typings are stricter than a fake needs.
- Pure logic (the ping budget, when to ping, hit or miss, tokens saved, text formatting) lives in small functions with no `$`, so it is easy to test.
- Module-level variables reset on every reload. Anything that must survive a reload goes in `$.state` with a declared type contract.
- Text shown to the person is short and plain: a time, a duration, a token count. No formulas, no questions.
- Comments explain why, not what.
