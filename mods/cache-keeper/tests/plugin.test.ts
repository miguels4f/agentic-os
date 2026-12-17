import type { On, PluginOptions, RenderElement, RenderSurface } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'

const MIN = 60_000
const NOW = new Date(2026, 9, 8, 16, 0, 0).getTime()
const SURFACES = ['terminal', 'desktop'] as const
const SUMMARY = '## Goal\nFinish cache-keeper.\n## Next steps\n1. Tests.'

type World = {
  percent?: number
  rate?: number
  answer?: string
  fork?: 'ok' | 'nothing'
}

function world(on: On, w: World = {}) {
  const store = new Map<string, unknown>()
  const seen = {
    toasts: [] as string[],
    status: [] as (string | undefined)[],
    asked: [] as string[],
    writes: [] as { path: string; text: string }[],
    commands: [] as string[],
    fills: [] as string[],
    forks: 0,
    store,
    clock: mock.clock(on, { now: NOW }),
  }
  mock.env(on, { HOME: '/Users/yourname' })
  on('store.get', ($, e) => ({ value: store.get(e.key) }))
  on('store.set', ($, e) => {
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  // The roster of surfaces, as the engine keeps it: the desktop app joins after the start.
  const surfaces: RenderSurface[] = []
  on('session.start', ($, e) => {
    if (e.surface) surfaces.push(e.surface)
    return { cwd: e.cwd }
  })
  on('session.attach', ($, e) => {
    surfaces.push(e.surface)
    return { clientId: e.clientId }
  })
  on('session.surfaces', () => ({ value: [...surfaces] }))
  on('session.detach', ($, e) => {
    const at = surfaces.indexOf(e.surface)
    if (at >= 0) surfaces.splice(at, 1)
    return { clientId: e.clientId }
  })
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: 'sess-1234567890' }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('command.register', () => ({ value: { command: 'x' } }))
  // The engine's own drawing of the mode labels, beneath the plugin.
  on('ui.render', { component: 'SessionMode' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return h(Text, null, e.props.modes.join(' & ')) as RenderElement
  })
  on('session.usage', () => ({
    value: {
      startedAt: NOW - 90 * MIN,
      context: { tokens: 84_000, window: 200_000, percent: w.percent ?? 42 },
      rateLimits: [{ kind: 'five_hour', percentUsed: w.rate ?? 30, resetsAt: new Date(2026, 9, 8, 18, 30).toISOString() }],
      cost: { usd: 3.4 },
    },
  }))
  on('ui.toast', ($, e) => {
    seen.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', ($, e) => {
    seen.status.push(e.text)
    return { value: undefined }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('model.fork', () => {
    seen.forks += 1
    return { value: w.fork === 'nothing' ? { isAnswered: false, reason: 'nothing-to-fork' } : { isAnswered: true, text: SUMMARY, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }
  })
  on('fs.write', ($, e) => {
    seen.writes.push({ path: e.path, text: e.text })
    return { value: undefined }
  })
  on('command.run', ($, e) => {
    seen.commands.push(e.command)
    return {}
  })
  on('prompt.fill', ($, e) => {
    seen.fills.push(e.text)
    return { isFilled: true }
  })
  on('tool.call', ($, e) => {
    const q = (e as unknown as { questions: { question: string }[] }).questions?.[0]?.question ?? ''
    seen.asked.push(q)
    return { result: { questions: [], answers: { [q]: w.answer ?? 'Hand off' } } }
  })
  return seen
}

async function start($: Engine, seen: ReturnType<typeof world>, isInteractive = true) {
  await $.session.start({ cwd: '/Users/me/work/demo', surface: isInteractive ? 'terminal' : null, isInteractive })
  await seen.clock.advance(5)
}

async function turn($: Engine) {
  await $.turn.start({ text: 'hola', turnId: 't1' })
  await $.turn.complete({ answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't1', reason: 'answer' })
}

function run($: Engine, command: string) {
  return $.command.run({ command, args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
}

for (const surface of SURFACES) {
  test(`the meter joins the mode labels on ${surface}`, async ($, on) => {
    const seen = world(on)
    await start($, seen)
    await turn($)
    const ui = await $.ui.mount({ plugin: 'cache-keeper', surface, component: 'SessionMode', props: { modes: ['focus'] } })
    const text = (await ui.findAll({ type: 'Text' })).map(t => t.text).join(' ')
    expect(text).toMatch(/ctx 42% · 5h 30% · cache 60 min/)
  })

  test(`the pane shows context, limits, cost and cache on ${surface}`, async ($, on) => {
    const seen = world(on)
    await start($, seen)
    await turn($)
    await run($, 'cache')
    const ui = await $.ui.mount({
      plugin: 'cache-keeper',
      surface,
      component: 'Pane',
      requestId: 'cache-keeper',
      props: { title: 'Cache and limits', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} },
    })
    expect(await ui.find({ text: /42% · 84k of 200k/ })).toBeDefined()
    expect(await ui.find({ text: /5h .* 30% · resets 18:30/ })).toBeDefined()
    expect(await ui.find({ text: /\$3\.40 at API prices/ })).toBeDefined()
    expect(await ui.find({ text: /Expires in 60 min/ })).toBeDefined()
    await ui.press({ key: 'handoff' })
    expect(seen.asked).toHaveLength(1)
    expect(seen.commands).toEqual(['clear'])
    expect(seen.fills).toHaveLength(1)
  })
}

test('warns once before the cache expires, then shows it cold', async ($, on) => {
  const seen = world(on)
  await start($, seen)
  await turn($)
  await seen.clock.advance(56 * MIN)
  const warnings = seen.toasts.filter(t => /cache expires in/.test(t))
  expect(warnings).toHaveLength(1)
  expect(seen.status.at(-1)).toMatch(/cache expires in [0-4]:\d\d · \/handoff/)
  await seen.clock.advance(5 * MIN)
  expect(seen.toasts.filter(t => /cache expires in/.test(t))).toHaveLength(1)
  expect(seen.status.at(-1)).toBe('cache expired: the next message reloads ~84k tokens')
})

const FIVE_MINUTES: PluginOptions = { cacheTtl: '5m' }
test('with a 5-minute cache the warning comes 2.5 minutes before', { options: FIVE_MINUTES }, async ($, on) => {
  const seen = world(on)
  await start($, seen)
  await turn($)
  await seen.clock.advance(2 * MIN)
  expect(seen.toasts.filter(t => /cache expires in/.test(t))).toHaveLength(0)
  await seen.clock.advance(MIN)
  expect(seen.toasts.filter(t => /cache expires in/.test(t))).toHaveLength(1)
})

test('a full context and a plan limit each warn once; plan warnings are remembered across sessions', async ($, on) => {
  const seen = world(on, { percent: 85, rate: 90 })
  await start($, seen)
  await turn($)
  await seen.clock.advance(60_000)
  expect(seen.toasts.filter(t => /Context at 85%/.test(t))).toHaveLength(1)
  expect(seen.toasts.filter(t => /Plan limit 5h at 90%/.test(t))).toHaveLength(1)
  expect(Object.keys((seen.store.get('seen') as Record<string, number>) ?? {})).toHaveLength(1)
})

test('/handoff summarises, saves, clears and leaves the summary in the prompt', async ($, on) => {
  const seen = world(on)
  await start($, seen)
  await turn($)
  await run($, 'handoff')
  await seen.clock.advance(5)
  expect(seen.asked[0]).toMatch(/save it in \/Users\/yourname\/\.claude\/handoffs.*Continue\?/)
  expect(seen.forks).toBe(1)
  expect(seen.writes[0]?.path).toBe('/Users/yourname/.claude/handoffs/2026-10-08-1600-sess-123.md')
  expect(seen.writes[0]?.text).toMatch(/Finish cache-keeper/)
  expect(seen.commands).toEqual(['clear'])
  expect(seen.fills[0]).toMatch(/^Resume the work of the previous session\. Handoff \(saved to .*\):\n\n## Goal/)
})

test('cancelling the handoff changes nothing', async ($, on) => {
  const seen = world(on, { answer: 'Cancel' })
  await start($, seen)
  await turn($)
  await run($, 'handoff')
  await seen.clock.advance(5)
  expect(seen.forks).toBe(0)
  expect(seen.writes).toHaveLength(0)
  expect(seen.commands).toEqual([])
})

test('nothing to summarise: no file, no clear', async ($, on) => {
  const seen = world(on, { fork: 'nothing' })
  await start($, seen)
  await run($, 'handoff')
  await seen.clock.advance(5)
  expect(seen.writes).toHaveLength(0)
  expect(seen.commands).toEqual([])
  expect(seen.toasts.some(t => /there is no conversation to summarise yet/.test(t))).toBe(true)
})

test('no handoff while Claude is working', async ($, on) => {
  const seen = world(on)
  await start($, seen)
  await $.turn.start({ text: 'hola', turnId: 't1' })
  await run($, 'handoff')
  await seen.clock.advance(5)
  expect(seen.asked).toHaveLength(0)
  expect(seen.toasts.some(t => /Wait for Claude to finish/.test(t))).toBe(true)
})

test('headless sessions never hand off', async ($, on) => {
  const seen = world(on)
  await start($, seen, false)
  const out = await run($, 'handoff')
  expect(String((out as { text?: string }).text)).toMatch(/The handoff needs someone at the prompt/)
  expect(seen.asked).toHaveLength(0)
})

test('a desktop-app session (started by the SDK, the app attaching afterwards) hands off once the app joins', async ($, on) => {
  const seen = world(on)
  await $.session.start({ cwd: '/Users/me/work/demo', surface: null, isInteractive: false })
  await seen.clock.advance(5)
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await turn($)
  const out = await run($, 'handoff')
  await seen.clock.advance(5)
  expect((out as { text?: string }).text).toBeUndefined()
  expect(seen.asked).toHaveLength(1)
  expect(seen.commands).toEqual(['clear'])
  expect(seen.fills).toHaveLength(1)
})

test('a mod loaded into a desktop-app session already attached (no attach event to come) hands off', async ($, on) => {
  const seen = world(on)
  await $.session.start({ cwd: '/Users/me/work/demo', surface: 'desktop', isInteractive: false })
  await seen.clock.advance(5)
  await turn($)
  const out = await run($, 'handoff')
  await seen.clock.advance(5)
  expect((out as { text?: string }).text).toBeUndefined()
  expect(seen.asked).toHaveLength(1)
  expect(seen.commands).toEqual(['clear'])
})

test('once the desktop app leaves, no handoff', async ($, on) => {
  const seen = world(on)
  await $.session.start({ cwd: '/Users/me/work/demo', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await $.session.detach({ surface: 'desktop', clientId: 'desktop:default', reason: 'detach' })
  const out = await run($, 'handoff')
  expect(String((out as { text?: string }).text)).toMatch(/The handoff needs someone at the prompt/)
  expect(seen.asked).toHaveLength(0)
})

test('a terminal joining a -p run does not make it attended: still no handoff', async ($, on) => {
  const seen = world(on)
  await start($, seen, false)
  await $.session.attach({ surface: 'terminal', clientId: 'terminal:1' })
  const out = await run($, 'handoff')
  expect(String((out as { text?: string }).text)).toMatch(/The handoff needs someone at the prompt/)
  expect(seen.asked).toHaveLength(0)
})

test('a model switch teaches the real cache lifetime', async ($, on) => {
  const seen = world(on)
  on('classic.PreModelSwitch', () => ({}))
  await start($, seen)
  await $.classic.PreModelSwitch({
    from_model: 'a',
    to_model: 'b',
    requested_model: null,
    source: 'command',
    context_tokens: 1,
    prompt_cache_warm: true,
    cache_ttl: '5m',
    estimated_cache_write_usd: 0,
    pricing: 'catalog',
  } as never)
  expect(seen.store.get('ttl')).toBe('5m')
})
