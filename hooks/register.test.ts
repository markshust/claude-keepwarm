import { expect, mock, test } from 'claude-code/testing'

import { clockTime } from './format.ts'

const T0 = 1_000_000
const HOUR = 3_600_000
const MINUTE = 60_000
const USAGE = {
  input_tokens: 10,
  output_tokens: 5,
  cache_read_input_tokens: 99_000,
  cache_creation_input_tokens: 0,
}

type Away = Record<string, unknown>
type Fork = { isAnswered: boolean; usage?: typeof USAGE; text?: string; reason?: string }

// One place for the engine fakes: later tasks add theirs here.
function engine(on: any, init: { cache?: any; model?: string | Error } = {}) {
  const world = {
    cache: 'cache' in init ? init.cache : { isWarm: true, ttl: '1h', recacheTokens: 100_000, expiresAt: T0 + HOUR },
    status: 'idle' as string | undefined,
    model: init.model ?? 'claude-test-1',
    rateLimits: [] as any[],
    fork: (): Fork | Promise<Fork> => ({ isAnswered: true, text: 'ok', usage: USAGE }),
    forks: [] as any[],
    state: undefined as Away | undefined,
    // Runs once, inside the next state read: how a test lands an event mid-write.
    onNextGet: undefined as (() => Promise<unknown>) | undefined,
    onModel: undefined as (() => void) | undefined,
    // Every `$.ui.status` text in order (undefined is a clear), every `$.ui.log` line, the commands registered.
    statuses: [] as (string | undefined)[],
    logs: [] as string[],
    commands: [] as string[],
    // When set, the UI calls throw: a broken UI must never stop the mod.
    isUiBroken: false,
    // The shared history in `$.store`, its version, the id `$.session.id()` answers, and how a test
    // stands for a locked or conflicting store: `isStoreBroken` rejects every call, `conflicts` makes
    // that many versioned writes answer `isSet: false`.
    history: undefined as unknown,
    historyVersion: 1,
    sessionId: 's1',
    isStoreBroken: false,
    conflicts: 0,
    storeCalls: 0,
    // Holds the next store read until it settles: how a test makes two history updates overlap.
    gate: undefined as Promise<void> | undefined,
  }
  const clock = mock.clock(on, { now: T0 })
  on('session.usage', () => ({
    value: { context: {}, rateLimits: world.rateLimits, promptCache: world.cache },
  }))
  on('session.info', () => ({ value: { transcriptPath: '', state: world.status ? { status: world.status } : undefined } }))
  on('session.model', () => {
    world.onModel?.()
    if (world.model instanceof Error) throw world.model
    return { value: world.model }
  })
  on('model.fork', async (_: any, e: any) => {
    world.forks.push(e)
    return { value: await world.fork() }
  })
  on('state.get', async () => {
    const landing = world.onNextGet
    world.onNextGet = undefined
    await landing?.()
    return { value: { value: world.state, version: 1 } }
  })
  on('state.set', (_: any, e: any) => {
    world.state = e.value as Away
    return { value: { isSet: true, version: 2 } }
  })
  on('store.get', async (_: any, e: any) => {
    world.storeCalls++
    const gate = world.gate
    world.gate = undefined
    await gate
    if (world.isStoreBroken) throw new Error('store is locked')
    return e.isVersioned ? { value: world.history, version: world.historyVersion } : { value: world.history }
  })
  on('store.set', (_: any, e: any) => {
    world.storeCalls++
    if (world.isStoreBroken) throw new Error('store is locked')
    if (e.ifVersion !== undefined && (world.conflicts > 0 || e.ifVersion !== world.historyVersion)) {
      world.conflicts = Math.max(0, world.conflicts - 1)
      return { value: { isSet: false, version: world.historyVersion } }
    }
    world.history = e.value
    world.historyVersion++
    return { value: { isSet: true, version: world.historyVersion } }
  })
  on('session.id', () => ({ value: world.sessionId }))
  on('ui.status', (_: any, e: any) => {
    if (world.isUiBroken) throw new Error('no ui')
    world.statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.log', (_: any, e: any) => {
    if (world.isUiBroken) throw new Error('no ui')
    world.logs.push(e.text)
    return { value: undefined }
  })
  on('command.register', (_: any, e: any) => {
    world.commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: 'done' }))
  on('session.measure', (_: any, e: any) => ({ changed: e.changed }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  on('command.run', (_: any, e: any) => ({ text: `ran ${e.command}`, isTextDisplayOnly: true }))
  on('session.end', (_: any, e: any) => ({ sessionId: e.sessionId }))
  on('session.compact', (_: any, e: any) => ({ messages: e.messages }))
  on('session.load', () => ({ id: 's1' }))
  return { world, clock }
}

const start = ($: any, isInteractive = true) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive })
const turn = ($: any, extra: object = {}) => $.turn.complete({ answer: 'hi', reason: 'answer', ...extra })

test('it pings once a minute before expiry after a main turn completes', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)

  await clock.advance(HOUR - MINUTE - 1)
  expect(world.forks.length).toBe(0)
  await clock.advance(1)
  expect(world.forks.length).toBe(1)
})

const PERSON = { kind: 'composer' } as const
const submit = ($: any, text = 'hello', extra: object = {}) =>
  $.prompt.submit({ text, origin: PERSON, wait: false, ...extra } as any)
const command = ($: any, name: string, args = '') => $.command.run({ command: name, args })
const measure = ($: any, world: any) =>
  $.session.measure({ context: {}, rateLimits: world.rateLimits, promptCache: world.cache, changed: ['promptCache'] })
const hit = { isAnswered: true, text: 'ok', usage: USAGE }
const miss = { isAnswered: true, text: 'ok', usage: { ...USAGE, cache_read_input_tokens: 0, cache_creation_input_tokens: 99_000 } }
const FIRST = HOUR - MINUTE

// Runs `count` pings, one per expiry minus a minute.
async function pingTimes(clock: any, count: number) {
  for (let i = 0; i < count; i++) await clock.advance(FIRST)
}

test('it sends no ping when nothing is cached', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  for (const cache of [undefined, { isWarm: false, ttl: '1h' }, { isWarm: true, ttl: '1h', expiresAt: clock.now() + HOUR }]) {
    world.cache = cache
    await turn($)
    await clock.advance(2 * HOUR)
  }
  expect(world.forks.length).toBe(0)
})

test('it sends no ping in a headless session', async ($, on) => {
  const { world, clock } = engine(on)
  await start($, false)
  await turn($)
  await clock.advance(2 * HOUR)
  expect(world.forks.length).toBe(0)
})

test("it ignores a subagent's turn", async ($, on) => {
  const { world, clock } = engine(on, { cache: undefined })
  await start($)
  world.cache = { isWarm: true, ttl: '1h', recacheTokens: 100_000, expiresAt: T0 + HOUR }
  await turn($, { agentId: 'sub-1' })
  await clock.advance(2 * HOUR)
  expect(world.forks.length).toBe(0)
})

test('it sends one fork ping when the timer fires and the session is idle', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(FIRST)
  expect(world.forks.length).toBe(1)
  expect(world.forks[0].prompt).toContain('ok')
})

test('it names no effort on the ping', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(FIRST)
  expect('effort' in world.forks[0]).toBe(false)
})

test('it sends no ping when the timer fires while the session is busy', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  world.status = 'busy'
  await clock.advance(FIRST)
  world.status = 'idle'
  await clock.advance(3 * HOUR)
  expect(world.forks.length).toBe(0)
})

test('it sends no ping when the timer fires after the cache expired', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  world.cache = { ...world.cache, expiresAt: T0 + 30_000 }
  await clock.advance(3 * HOUR)
  expect(world.forks.length).toBe(0)
})

test('it pings again a minute before the next expiry after a ping that read the cache', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(FIRST)
  await clock.advance(FIRST - 1)
  expect(world.forks.length).toBe(1)
  await clock.advance(1)
  expect(world.forks.length).toBe(2)
})

test('it stops after the budget of pings is spent', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(4)
  expect(world.state?.stopped).toBe('budget-spent')
})

test('it sends more pings on a model with a cheaper cache read', async ($, on) => {
  const { world, clock } = engine(on, { model: 'claude-opus-5-5' })
  await start($)
  await turn($)
  await clock.advance(20 * HOUR)
  expect(world.forks.length).toBe(9)
})

test('it uses the default read price when the model cannot be read', async ($, on) => {
  const { world, clock } = engine(on, { model: new Error('no model') })
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(4)
})

test('it stops and pings no more after a miss, even when the cache record changes', async ($, on) => {
  const { world, clock } = engine(on)
  world.fork = () => miss
  await start($)
  await turn($)
  await clock.advance(FIRST)
  expect(world.forks.length).toBe(1)
  expect(world.state?.stopped).toBeDefined()
  world.cache = { ...world.cache, expiresAt: clock.now() + HOUR }
  await measure($, world)
  await clock.advance(5 * HOUR)
  expect(world.forks.length).toBe(1)
})

test('it stops quietly when there is nothing to fork', async ($, on) => {
  const { world, clock } = engine(on)
  world.fork = () => ({ isAnswered: false, reason: 'nothing-to-fork' })
  await start($)
  await turn($)
  await clock.advance(5 * HOUR)
  expect(world.forks.length).toBe(1)
  expect(world.state?.stopped).toBe('nothing-to-fork')
})

test('it resets the ping count when the person sends a message', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await pingTimes(clock, 3)
  await submit($)
  world.cache = { ...world.cache, expiresAt: clock.now() + HOUR }
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(7)
})

test('it resets the ping count and keeps pinging when the person runs a slash command that starts no turn', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await pingTimes(clock, 3)
  await submit($, '/cost', { command: { name: 'cost', args: '' } })
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(7)
})

test('it keeps the ping count for a prompt the person did not send', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await pingTimes(clock, 3)
  await submit($, 'done', { origin: { kind: 'task-notification', wait: false } })
  await submit($, 'sdk', { origin: { kind: 'sdk' } })
  await submit($, 'meta', { isMeta: true })
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(4)
})

test('it keeps the ping count and the timer for /keepwarm', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await pingTimes(clock, 3)
  await submit($, '/keepwarm', { command: { name: 'keepwarm', args: '' } })
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(4)
})

test('it ignores a ping result that lands after the person sent a message', async ($, on) => {
  const { world, clock } = engine(on)
  let land: () => void = () => {}
  world.fork = () => new Promise<Fork>((resolve) => (land = () => resolve(hit)))
  await start($)
  await turn($)
  await clock.advance(FIRST)
  expect(world.forks.length).toBe(1)
  await submit($)
  land()
  await clock.settle()
  expect(world.state?.pingsUsed).toBe(0)
  expect(world.state?.tokensSpent).toBe(0)
  expect(world.state?.warmUntil).toBeUndefined()
})

test('it drops a ping result that lands after /effort', async ($, on) => {
  const { world, clock } = engine(on)
  let land: () => void = () => {}
  world.fork = () => new Promise<Fork>((resolve) => (land = () => resolve(hit)))
  await start($)
  await turn($)
  await clock.advance(FIRST)
  expect(world.forks.length).toBe(1)
  await command($, 'effort', 'high')
  land()
  await clock.settle()
  expect(world.state?.pingsUsed).toBe(0)
  expect(world.state?.tokensSpent).toBe(0)
  expect(world.state?.warmUntil).toBeUndefined()
  expect(world.state?.stopped).toBe('settings')
  await clock.advance(3 * HOUR)
  expect(world.forks.length).toBe(1)
})

test('it keeps the settings stop when the person sends a message, until that turn completes', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await command($, 'model', 'x')
  await submit($, 'hello')
  expect(world.state?.stopped).toBe('settings')
  await clock.advance(3 * HOUR)
  expect(world.forks.length).toBe(0)
  world.cache = { ...world.cache, expiresAt: clock.now() + HOUR }
  await turn($)
  expect(world.state?.stopped).toBeUndefined()
  await clock.advance(FIRST)
  expect(world.forks.length).toBe(1)
})

test('it keeps pinging after a built-in command that changes no setting', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await command($, 'cost')
  expect(world.state?.stopped).toBeUndefined()
  await clock.advance(FIRST)
  expect(world.forks.length).toBe(1)
})

test("it returns a built-in command's result unchanged", async ($, on) => {
  engine(on)
  await start($)
  expect(await command($, 'model', 'x')).toEqual({ text: 'ran model', isTextDisplayOnly: true })
  expect(await command($, 'cost')).toEqual({ text: 'ran cost', isTextDisplayOnly: true })
})

test('it claims no saving when a setting changed while the cache was kept warm', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(FIRST + 10 * MINUTE)
  expect(world.forks.length).toBe(1)
  await command($, 'model', 'x')
  await submit($)
  expect(world.logs).toEqual([])
})

test('it stops after /model, /effort or /fast until the next turn completes', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  for (const name of ['model', 'effort', 'fast']) {
    await turn($)
    await command($, name, 'x')
    await clock.advance(3 * HOUR)
    expect(world.forks.length).toBe(0)
    expect(world.state?.stopped).toBe('settings')
    world.cache = { ...world.cache, expiresAt: clock.now() + HOUR }
    await turn($)
    await clock.advance(FIRST)
    expect(world.forks.length).toBe(1)
    world.forks.length = 0
  }
})

test('it sends one ping when a turn completes and the cache record changes at the same time', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await Promise.all([turn($), measure($, world)])
  await clock.advance(FIRST)
  expect(world.forks.length).toBe(1)
})

test('it sends no ping after /clear until a new turn completes', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: {} } as any)
  await clock.advance(3 * HOUR)
  expect(world.forks.length).toBe(0)
  world.cache = { ...world.cache, expiresAt: clock.now() + HOUR }
  await turn($)
  await clock.advance(FIRST)
  expect(world.forks.length).toBe(1)
})

test('it sends no ping after a compaction until a new turn completes', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'x', toolUses: [] }] } as any)
  await clock.advance(3 * HOUR)
  expect(world.forks.length).toBe(0)
  world.cache = { ...world.cache, expiresAt: clock.now() + HOUR }
  await turn($)
  await clock.advance(FIRST)
  expect(world.forks.length).toBe(1)
})

test("it returns the turn's result unchanged", async ($, on) => {
  engine(on)
  await start($)
  expect((await turn($)).text).toBe('done')
})

test('it passes a prompt through unchanged', async ($, on) => {
  engine(on)
  await start($)
  expect((await submit($, 'hello there')).text).toBe('hello there')
})

test('it sends no ping after the session ends', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await $.session.end({ reason: 'other', sessionId: 's1', resume: {} } as any)
  await clock.advance(3 * HOUR)
  expect(world.forks.length).toBe(0)
})

test('it keeps the reset when the person sends a message while a ping result is being saved', async ($, on) => {
  const { world, clock } = engine(on)
  world.fork = () => {
    world.onNextGet = () => submit($)
    return hit
  }
  await start($)
  await turn($)
  await clock.advance(FIRST)
  await clock.settle()
  expect(world.forks.length).toBe(1)
  expect(world.state?.pingsUsed).toBe(0)
  expect(world.state?.tokensSpent).toBe(0)
  expect(world.state?.warmUntil).toBeUndefined()
})

test('it keeps the reset when the person sends a message while a stop is being saved', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  world.cache = { ...world.cache, expiresAt: T0 + 30_000 }
  world.onModel = () => (world.onNextGet = () => submit($))
  await clock.advance(FIRST)
  await clock.settle()
  expect(world.state?.stopped).toBeUndefined()
})

test('it keeps the reset when the person sends a message while a miss is being saved', async ($, on) => {
  const { world, clock } = engine(on)
  world.fork = () => {
    world.onNextGet = () => submit($)
    return miss
  }
  await start($)
  await turn($)
  await clock.advance(FIRST)
  await clock.settle()
  expect(world.state?.stopped).toBeUndefined()
  expect(world.state?.tokensSpent).toBe(0)
})

// --- status line, return message and /keepwarm ---

const localTime = (ms: number) => clockTime(ms, -new Date(ms).getTimezoneOffset() * MINUTE)
const lastStatus = (world: any) => world.statuses[world.statuses.length - 1]
const run = ($: any, args = '') => $.command.run({ command: 'keepwarm', args })
const LIFETIME_LESS_MARGIN = HOUR - MINUTE

test('it sets the status line when a timer is armed', async ($, on) => {
  const { world } = engine(on)
  await start($)
  await turn($)
  // The cache lapses at T0 + 1h; four pings of 59 minutes each follow.
  expect(lastStatus(world)).toBe(`cache warm until ${localTime(T0 + HOUR + 4 * LIFETIME_LESS_MARGIN)}`)
})

test('it updates the status line after a ping', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(FIRST)
  expect(lastStatus(world)).toBe(`cache warm until ${localTime(T0 + FIRST + HOUR + 3 * LIFETIME_LESS_MARGIN)}`)
})

test('it clears the status line in a headless session', async ($, on) => {
  const { world } = engine(on)
  await start($, false)
  await turn($)
  expect(world.statuses.length).toBeGreaterThan(0)
  expect(world.statuses.every((text: unknown) => text === undefined)).toBe(true)
})

test('it clears the status line when a ping cannot be sent and when the mod stops', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  world.status = 'busy'
  await clock.advance(FIRST)
  expect(lastStatus(world)).toBe(undefined)

  world.status = 'idle'
  world.fork = () => miss
  world.cache = { ...world.cache, expiresAt: clock.now() + HOUR }
  await turn($)
  expect(lastStatus(world)).toBeDefined()
  await clock.advance(FIRST)
  expect(lastStatus(world)).toBe(undefined)
})

test('it clears the status line after /clear, a compaction or /model', async ($, on) => {
  const { world } = engine(on)
  await start($)
  const actions = [
    () => $.session.end({ reason: 'clear', sessionId: 's1', resume: {} } as any),
    () => $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'x', toolUses: [] }] } as any),
    () => command($, 'model', 'x'),
  ]
  for (const action of actions) {
    await turn($)
    expect(lastStatus(world)).toBeDefined()
    await action()
    expect(lastStatus(world)).toBe(undefined)
  }
})

test('it clears the status line after /model', async ($, on) => {
  const { world } = engine(on)
  await start($)
  await turn($)
  expect(lastStatus(world)).toBeDefined()
  await command($, 'model', 'x')
  expect(lastStatus(world)).toBe(undefined)
})

test('it logs the return message when the person comes back after a ping', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(FIRST + 10 * MINUTE)
  await submit($)
  expect(world.logs).toEqual(['Kept your cache warm for 1h 9m. Saved about 180k tokens.'])
})

test('it logs why pinging stopped when the budget ran out before the person came back', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  await submit($)
  expect(world.logs).toEqual([`Cache went cold at ${localTime(T0 + 4 * FIRST + HOUR)} after 4 pings: the ping budget was spent.`])
})

test('it logs a kept-warm message when the budget ran out but the cache is still warm', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(5 * FIRST)
  expect(world.state?.stopped).toBe('budget-spent')
  await submit($)
  expect(world.logs.length).toBe(1)
  expect(world.logs[0]?.startsWith('Kept your cache warm for 4h 55m.')).toBe(true)
})

test('it logs nothing when the person replies before any ping', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(10 * MINUTE)
  await submit($)
  expect(world.logs).toEqual([])
})

test('it logs nothing for /keepwarm or a prompt the person did not send', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(FIRST + MINUTE)
  await submit($, '/keepwarm', { command: { name: 'keepwarm', args: '' } })
  await submit($, 'done', { origin: { kind: 'task-notification', wait: false } })
  await submit($, 'meta', { isMeta: true })
  expect(world.logs).toEqual([])
})

test('it logs the return message once', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(FIRST + MINUTE)
  await submit($)
  await submit($)
  expect(world.logs.length).toBe(1)
})

test('it never asks the person a question', async ($, on) => {
  const { world, clock } = engine(on)
  const asked: string[] = []
  for (const name of ['ui.toast', 'ui.open', 'ui.input']) {
    on(name as any, () => {
      asked.push(name)
      return { value: undefined } as any
    })
  }
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  await run($, '8h')
  await run($, 'off')
  await submit($)
  expect(world.logs.length).toBeGreaterThan(0)
  expect(asked).toEqual([])
})

test('it keeps pinging and resetting when the status line and the log fail', async ($, on) => {
  const { world, clock } = engine(on)
  world.isUiBroken = true
  await start($)
  await turn($)
  await clock.advance(FIRST)
  expect(world.forks.length).toBe(1)
  await submit($)
  expect(world.state?.pingsUsed).toBe(0)
  await clock.advance(FIRST)
  expect(world.forks.length).toBe(2)
})

test('it registers the keepwarm command at session start', async ($, on) => {
  const { world } = engine(on)
  await start($)
  expect(world.commands).toEqual(['keepwarm'])
})

test('it does not register the keepwarm command in a headless session', async ($, on) => {
  const { world } = engine(on)
  await start($, false)
  expect(world.commands).toEqual([])
})

test('it answers keepwarm with the state, pings used and tokens spent', async ($, on) => {
  const { clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(FIRST)
  const answer = await run($)
  expect(answer.text).toContain('keepwarm is on')
  expect(answer.text).toContain(`cache warm until ${localTime(T0 + FIRST + HOUR + 3 * LIFETIME_LESS_MARGIN)}`)
  expect(answer.text).toContain('Pings used: 1 of 4')
  expect(answer.text).toContain('Tokens spent: 10k')
})

test("it keeps the keepwarm answer out of the model's requests", async ($, on) => {
  const { world } = engine(on)
  await start($)
  const answer = await run($, 'off')
  expect(answer.isTextDisplayOnly).toBe(true)
  expect((await run($, 'banana')).isTextDisplayOnly).toBe(true)
  expect(world.forks.length).toBe(0)
})

test('it stops pinging and clears the status line on keepwarm off', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await run($, 'off')
  expect(lastStatus(world)).toBe(undefined)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(0)
  // A person's message does not turn it back on.
  await submit($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(0)
  expect((await run($)).text).toContain('keepwarm is off')
})

test('it returns to the budget rule on keepwarm auto and pings without waiting for a turn', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await run($, 'off')
  await run($, 'auto')
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(4)
})

test('it clears a spent budget on keepwarm auto so pinging can start again', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.state?.stopped).toBe('budget-spent')
  await run($, 'auto')
  expect(world.state?.stopped).toBe(undefined)
})

test('it pings for the requested duration on keepwarm 8h', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  const answer = await run($, '8h')
  expect(answer.text).toContain('8h')
  await clock.advance(20 * HOUR)
  expect(world.forks.length).toBe(8)
})

test('it caps a requested duration at the break-even number of pings and says so', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  const answer = await run($, '100h')
  expect(answer.text).toContain('costs more than a restart')
  await clock.advance(100 * HOUR)
  expect(world.forks.length).toBe(19)
})

test('it goes back to automatic after /clear', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await run($, '8h')
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: {} } as any)
  await turn($)
  await clock.advance(20 * HOUR)
  expect(world.forks.length).toBe(4)
})

test('it answers an unknown argument with a usage hint', async ($, on) => {
  const { world } = engine(on)
  await start($)
  await turn($)
  const answer = await run($, 'banana')
  expect(answer.text).toContain('Use /keepwarm')
  expect(world.state?.mode).toBe(undefined)
})

test('it forgets when it stopped once the person is back', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.state?.stoppedAt).toBeDefined()
  await submit($, '/cost', { command: { name: 'cost', args: '' } })
  expect(world.state?.stopped).toBe(undefined)
  expect(world.state?.stoppedAt).toBe(undefined)
})

test('it claims no saving when no ping kept the cache warm', async ($, on) => {
  const { world, clock } = engine(on)
  world.fork = () => miss
  await start($)
  await turn($)
  await clock.advance(FIRST)
  expect(world.state?.stopped).toBeDefined()
  await submit($)
  expect(world.logs).toEqual([])
})

test('it says it is turned off in settings when asked to keep warm while disabled', { options: { enabled: false } }, async ($, on) => {
  const { world } = engine(on)
  await start($)
  for (const args of ['auto', '8h']) {
    const { text } = await run($, args)
    expect(text).toContain('turned off in the plugin settings')
  }
  expect(world.state?.mode).toBe(undefined)
})

test('it says pinging starts after the next message when a stop still stands', async ($, on) => {
  const { world, clock } = engine(on)
  world.fork = () => miss
  await start($)
  await turn($)
  await clock.advance(FIRST)
  expect(world.state?.stopped).toBeDefined()
  for (const args of ['8h', 'auto']) {
    const { text } = await run($, args)
    expect(text).toContain('starts after your next message')
  }
  expect(world.state?.stopped).toBeDefined()
})

test('it does not say pinging waits for a message when nothing stands in the way', async ($, on) => {
  engine(on)
  await start($)
  await turn($)
  expect((await run($, '8h')).text).not.toContain('next message')
})

test('it logs nothing when nothing was pinged and nothing stopped, even after the cache lapsed', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  world.status = 'busy'
  await clock.advance(2 * HOUR)
  await submit($)
  expect(world.logs).toEqual([])
})

test('it shows the last stretch when the context is too small to ping', async ($, on) => {
  const { world } = engine(on, { cache: { isWarm: true, ttl: '1h', recacheTokens: 10_000, expiresAt: T0 + HOUR } })
  await start($)
  await turn($)
  expect(lastStatus(world)).toBe(`cache warm until ${localTime(T0 + HOUR)} (last)`)
})

// ---- Task 004: the learned return rule ----

const rec = (awayMs: number | null, returned = true) => ({ leftAt: T0, awayMs, returned })
const many = (count: number, make: (i: number) => any) => Array.from({ length: count }, (_, i) => make(i))
const seed = (world: any, records: any[], pending: object = {}) => {
  world.history = { records, pending }
}
// They return about ten hours after leaving, within the reach of the spend cap: the rule should ping through.
const LONG_AWAY = many(40, (i) => rec(10 * HOUR + i * MINUTE))
// They return two hours after leaving: two pings are worth it, then nobody is left.
const TWO_HOURS = many(40, () => rec(2 * HOUR))
const NEVER = many(40, () => rec(null, false))
const learn = (extra: object = {}) => ({ options: { learn: true, ...extra } })

test('it uses the fixed budget while the history has fewer than 30 absences of an hour or more', async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, [...many(29, () => rec(40 * HOUR)), ...many(50, () => rec(10 * MINUTE))])
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(4)
  expect(world.state?.stopped).toBe('budget-spent')
})

test('it pings past the fixed budget when the history says a return is likely', async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, LONG_AWAY)
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBeGreaterThan(4)
  expect(world.state?.stopped).toBe(undefined)
})

test('it stops before the fixed budget when the history says a return is unlikely', async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, TWO_HOURS)
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(2)
  expect(world.state?.stopped).toBe('unlikely-return')
  expect(world.state?.stoppedAt).toBeGreaterThan(T0)
})

test('it never spends more on pings than one restart costs under the learned rule', async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, LONG_AWAY)
  // Each ping costs about 40k tokens in output alone: the restart is worth 190k.
  world.fork = () => ({ isAnswered: true, text: 'ok', usage: { ...USAGE, output_tokens: 6000 } })
  await start($)
  await turn($)
  await clock.advance(50 * HOUR)
  expect(world.forks.length).toBeGreaterThanOrEqual(4)
  expect(world.forks.length).toBeLessThanOrEqual(5)
  expect(world.state?.tokensSpent).toBeLessThanOrEqual(190_000 + 40_000)
  expect(world.state?.stopped).not.toBe(undefined)
})

test('it uses the fixed budget when learning is turned off', { options: { learn: false } }, async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, LONG_AWAY)
  await start($)
  await turn($)
  await submit($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(4)
  expect(world.storeCalls).toBe(0)
})

test('it uses the fixed budget when the store read is rejected', async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, LONG_AWAY)
  world.isStoreBroken = true
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(4)
})

test('it records the return gap in the store when the person comes back', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(5 * HOUR)
  await submit($)
  await turn($)
  await clock.settle()
  expect((world.history as any).records).toEqual([{ leftAt: T0, awayMs: 5 * HOUR, returned: true }])
  expect((world.history as any).pending).toEqual({ s1: { leftAt: T0 + 5 * HOUR } })
})

test('it records the away time under the ending session\'s id at /clear', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.advance(2 * HOUR)
  world.sessionId = 's2'
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: {} } as any)
  expect((world.history as any).records).toEqual([{ leftAt: T0, awayMs: 2 * HOUR, returned: false }])
  expect((world.history as any).pending).toEqual({})
})

test('it carries on when the store write is rejected', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await clock.settle()
  const before = world.history
  world.isStoreBroken = true
  expect(await turn($)).toEqual({ text: 'done' })
  expect(await submit($)).toEqual({ text: 'hello' })
  await $.session.end({ reason: 'other', sessionId: 's1', resume: {} } as any)
  await clock.settle()
  expect(world.history).toEqual(before)
})

test('it retries a conflicting store write up to three times', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  world.conflicts = 2
  await turn($)
  await clock.settle()
  expect((world.history as any).pending).toEqual({ s1: { leftAt: T0 } })
  world.conflicts = 3
  await clock.advance(MINUTE)
  await turn($)
  await clock.settle()
  expect((world.history as any).pending).toEqual({ s1: { leftAt: T0 } })
})

test('it records nothing in a headless session', async ($, on) => {
  const { world, clock } = engine(on)
  await start($, false)
  await turn($)
  await submit($)
  await $.session.end({ reason: 'other', sessionId: 's1', resume: {} } as any)
  await clock.settle()
  expect(world.history).toBe(undefined)
  expect(world.storeCalls).toBe(0)
})

test('it still stops on a cache miss under the learned rule', async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, LONG_AWAY)
  world.fork = () => miss
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(1)
  expect(world.state?.stopped).toBe('miss')
})

test('it goes back to pinging after an unlikely-return stop on keepwarm auto', async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, NEVER)
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.state?.stopped).toBe('unlikely-return')
  expect(world.forks.length).toBe(0)
  seed(world, LONG_AWAY)
  await run($, 'auto')
  expect(world.state?.stopped).toBe(undefined)
  world.cache = { ...world.cache, expiresAt: clock.now() + HOUR }
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBeGreaterThan(4)
})

test('it shows the planned pings, not the budget, in the status line under the learned rule', async ($, on) => {
  const { world } = engine(on)
  seed(world, TWO_HOURS)
  await start($)
  await turn($)
  // Two pings are planned: warm until the expiry plus two lifetimes less the margin.
  expect(lastStatus(world)).toBe(`cache warm until ${localTime(T0 + HOUR + 2 * LIFETIME_LESS_MARGIN)}`)
})

test('it says which rule is in use in the keepwarm answer', async ($, on) => {
  const { world } = engine(on)
  await start($)
  seed(world, [...many(12, () => rec(5 * HOUR)), ...many(3, () => rec(10 * MINUTE))])
  expect((await run($)).text).toContain('Learning your pattern (12 of 30 long absences recorded).')
  seed(world, LONG_AWAY)
  expect((await run($)).text).toContain('Using your away history (40 away times).')
})

test('it stops in the evening when the return is beyond what the spend cap can reach', async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, many(40, (i) => rec(25 * HOUR + i * MINUTE)))
  await start($)
  await turn($)
  await clock.advance(30 * HOUR)
  expect(world.forks.length).toBe(0)
  expect(world.state?.stopped).toBe('unlikely-return')
})

test('it stops on the spend cap, not the plan, while the return is within reach', async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, many(40, (i) => rec(7 * HOUR + i * MINUTE)))
  world.fork = () => ({ isAnswered: true, text: 'ok', usage: { ...USAGE, output_tokens: 6000 } })
  await start($)
  await turn($)
  await clock.advance(10 * HOUR)
  expect(world.forks.length).toBe(5)
  expect(world.state?.stopped).toBe('budget-spent')
})

test('it plans the keepwarm answer from the history', async ($, on) => {
  const { world } = engine(on)
  seed(world, TWO_HOURS)
  await start($)
  await turn($)
  const text = (await run($)).text
  expect(text).toContain(`cache warm until ${localTime(T0 + HOUR + 2 * LIFETIME_LESS_MARGIN)}`)
  expect(text).toContain('Pings used: 0 of 2.')
})

test('it leaves the rule line out of the keepwarm answer for a set duration', async ($, on) => {
  const { world } = engine(on)
  seed(world, LONG_AWAY)
  await start($)
  await turn($)
  await run($, '8h')
  expect((await run($)).text).not.toContain('away history')
})

test("it closes this session's own pending leave when a fresh process starts", async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, [], { s1: { leftAt: T0 - HOUR }, s2: { leftAt: T0 - 2 * HOUR } })
  await start($)
  await clock.settle()
  expect((world.history as any).records).toEqual([{ leftAt: T0 - HOUR, awayMs: null, returned: false }])
  expect((world.history as any).pending).toEqual({ s2: { leftAt: T0 - 2 * HOUR } })
})

test('it keeps this session\'s pending leave when a reload starts the session again', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await turn($)
  await clock.settle()
  await start($)
  await clock.settle()
  expect((world.history as any).records).toEqual([])
  expect((world.history as any).pending).toEqual({ s1: { leftAt: T0 } })
})

test('it runs history updates in the order they were raised', async ($, on) => {
  const { world, clock } = engine(on)
  await start($)
  await clock.settle()
  let release = () => {}
  world.gate = new Promise<void>((resolve) => (release = resolve))
  await turn($)
  await submit($)
  release()
  await clock.settle()
  expect((world.history as any).pending).toEqual({ s1: { leftAt: T0, backAt: T0 } })
})

test('it counts the spend so far when working out how far the spend cap can reach', async ($, on) => {
  const { world, clock } = engine(on)
  seed(world, many(40, (i) => rec(15 * HOUR + i * MINUTE)))
  // The first ping costs 60k of the 190k a restart is worth: the return at fifteen hours is then out of reach.
  world.fork = () => ({ isAnswered: true, text: 'ok', usage: { ...USAGE, output_tokens: 12_000 } })
  await start($)
  await turn($)
  await clock.advance(20 * HOUR)
  expect(world.forks.length).toBe(1)
  expect(world.state?.stopped).toBe('unlikely-return')
})

test('it shows why pinging stopped in the /keepwarm summary while the stop stands', async ($, on) => {
  const { world, clock } = engine(on)
  world.fork = () => miss
  await start($)
  await turn($)
  await clock.advance(FIRST)
  expect((await run($)).text).toContain('Stopped: a ping missed the cache.')
  // Off is the person's own choice: the old reason would only confuse.
  await run($, 'off')
  expect(world.state?.stopped).toBe('miss')
  expect((await run($)).text?.includes('Stopped:')).toBe(false)
})
