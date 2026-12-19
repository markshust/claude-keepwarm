# claude-keepwarm

**Step away from Claude Code without paying to reload your whole conversation when you come back.**

Claude Code caches your conversation so each new message only pays a small fraction of the price for everything that came before. That cache expires after an hour, or after five minutes on some setups. Come back from a long lunch and your next message writes the entire context to the cache again, at up to 2× the normal input price.

keepwarm is a Claude Code mod that sends one tiny request just before the cache expires, which resets the clock. It works out for itself when that's worth doing and when to stop. It never asks you anything.

```
cache warm until 11:40 PM
```

And when you're back:

```
Kept your cache warm for 2h 10m. Saved about 370k tokens.
```

## What it saves

Take a 200,000-token conversation on Opus 5.5 with a one-hour cache, at API prices:

| | Cost |
| --- | --- |
| Coming back to a cold cache (full rewrite) | $1.60 |
| Coming back to a warm cache | $0.04 |
| One ping | about $0.04 |

Two pings cover a two-hour meeting for about $0.08. If you never come back, the default budget stops the pings at about a quarter of what one cold restart costs. The exception is a ping that misses the cache: that one can cost as much as a restart, so keepwarm stops at the first miss.

Prices are from [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing), checked December 2026. On a subscription, Anthropic doesn't publish how cache reads and writes count toward your usage limits, so the effect there is unknown.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install keepwarm --marketplace markshust/claude-keepwarm
```

Or from your shell:

```bash
claude plugin install keepwarm --marketplace markshust/claude-keepwarm
```

There's nothing to set up. Once a turn finishes with at least 50,000 tokens of context, the status line shows how long your cache will stay warm.

Built and tested on Claude Code 2.1.353.

> **Early release.** The logic is covered by 161 automated tests, but v0.1.0 hasn't been proven in long real sessions yet. Please [open an issue](https://github.com/markshust/claude-keepwarm/issues) if something looks off.

## How it decides

**At first, it follows a fixed budget.** Pings for one absence may cost up to a quarter of one cold restart. Cache reads are cheaper on some models, so the same budget goes further there:

| Model | Pings on a one-hour cache | Stays warm for about |
| --- | --- | --- |
| Fable 5.1, 5.2 | 19 | 20 hours |
| Opus 5.5, Sonnet 5.5 | 9 | 10 hours |
| Other models | 4 | 5 hours |

**Then it learns your habits.** After 30 absences of an hour or more, it stops using the fixed budget. Before each ping it looks at how long you've been gone, when you left and how similar absences turned out, then pings only if you're likely enough to return for it to pay off. It can ping through a quiet night if you usually come back in the morning, or stop early if you usually don't. Even then, it stops once the pings for one absence have cost about as much as one restart.

**It also stops when:**

- a ping misses the cache, since another could cost a full rewrite
- you've used 90% of your five-hour usage window
- the context is under 50,000 tokens
- you change `/model`, `/effort` or `/fast` (until your next turn)
- you run `/clear` or end the session

It does nothing in headless runs (`claude -p`).

## Commands

You don't need any of these, but they're there:

| Command | What it does |
| --- | --- |
| `/keepwarm` | Shows the current state |
| `/keepwarm 8h` | Keeps the cache warm for 8 hours after your last message. `90m` and `2h30m` work too |
| `/keepwarm off` | Stops for this session |
| `/keepwarm auto` | Goes back to deciding by itself |

```
> /keepwarm
keepwarm is on, cache warm until 11:40 PM.
Pings used: 0 of 9. Tokens spent: 0.
Learning your pattern (12 of 30 long absences recorded).
```

If you ask for longer than it's worth, keepwarm stops at the point where pinging would cost more than a restart, and tells you so. Changes last until you end the session or run `/clear`.

## Settings

Change these from `/plugin`, or pass them at install with `--config key=value`.

| Setting | Default | What it does |
| --- | --- | --- |
| `enabled` | `true` | Turns keepwarm on or off everywhere |
| `budgetShare` | `0.25` | The most the fixed budget may spend per absence, as a share of one cold restart |
| `minTokens` | `50000` | Leaves smaller conversations to expire |
| `learn` | `true` | Learns from your past absences. When off, the fixed budget always applies and nothing is recorded |

## Privacy

To learn your habits, keepwarm stores when you left, how long you were away, whether you came back, and the session ID. It keeps the latest 500 absences in Claude Code's plugin storage. It never stores your prompts, file paths or session titles, and has no analytics or servers of its own.

Each ping goes through Claude Code to the model you're already using, as a side request that resends your cached conversation and asks for a one-word reply. It doesn't add anything to your conversation.

## Good to know

- **Your computer has to stay awake.** If it sleeps past the expiry, the cache goes cold. keepwarm notices and skips the ping instead of paying for a rewrite.
- **"Tokens saved" are input-token equivalents.** Cache writes, reads and output are all converted to the price of a normal input token, with the cost of the pings taken off.
- **Each session decides for itself.** With three sessions open, each one spends its own budget.

## Development

There are no dependencies to install.

```bash
git clone https://github.com/markshust/claude-keepwarm.git
cd claude-keepwarm

claude plugin test .       # run the tests
claude plugin validate .   # check the manifest and types
claude --plugin-dir .      # try it in a session
```

The decisions live in small pure functions: [`policy.ts`](hooks/policy.ts) for prices and budgets, [`learn.ts`](hooks/learn.ts) for the learned rule and [`history.ts`](hooks/history.ts) for past absences. [`register.ts`](hooks/register.ts) connects them to Claude Code.

## License

[MIT](LICENSE)
