import type { On, PluginOptions, RenderSurface } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, mock, test } from 'claude-code/testing'

const MIN = 60_000
const NOW = 1_800_000_000_000
const ME = 'me-session-0000'
const FILE = '/Users/me/code/acme/app/src/app.ts'

type World = {
  answer?: string | 'dismiss'
  isInteractive?: boolean
  others?: Record<string, unknown>
}

function otherLog(sessionId: string, at: number, extra: Record<string, unknown> = {}) {
  return { sessionId, cwd: '/Users/me/code/acme', updatedAt: at, touches: { [FILE]: { at, tool: 'Edit' } }, ...extra }
}

/** The world beneath the plugin: store, clock, session id, the filesystem and the tools. */
function world(on: On, w: World = {}) {
  const store = new Map<string, unknown>(Object.entries(w.others ?? {}))
  const clock = mock.clock(on, { now: NOW })
  const seen = { asked: [] as string[], ran: [] as string[], store, clock }
  on('store.get', ($, e) => ({ value: store.get(e.key) }))
  on('store.set', ($, e) => {
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('store.delete', ($, e) => {
    store.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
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
  on('session.id', () => ({ value: ME }))
  on('command.register', () => ({ value: { command: 'collisions' } }))
  on('ui.log', () => ({ value: undefined }))
  on('fs.stat', ($, e) => ({ value: { kind: 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('tool.call', ($, e) => {
    if (e.tool === 'AskUserQuestion') {
      const q = (e as unknown as { questions: { question: string }[] }).questions[0]?.question ?? ''
      seen.asked.push(q)
      if (w.answer === 'dismiss') return { deny: 'The user dismissed the question.' }
      return { result: { questions: [], answers: { [q]: w.answer ?? 'Continue' } } }
    }
    seen.ran.push(String(e.tool))
    return { result: { ok: true } }
  })
  return seen
}

async function start($: Engine, isInteractive = true) {
  await $.session.start({ cwd: '/Users/me/code/acme/app', surface: isInteractive ? 'terminal' : null, isInteractive })
}

function edit($: Engine, path = FILE) {
  return $.tool.call({ tool: 'Edit', tool_use_id: `t-${Math.random()}`, file_path: path, old_string: 'a', new_string: 'b' })
}

function denied(result: unknown): string {
  const r = result as { deny?: string; text?: string; isError?: boolean }
  return r.deny ?? (r.isError ? (r.text ?? '') : '')
}

test('no other session: the edit runs, nothing is asked, and the touch is recorded', async ($, on) => {
  const seen = world(on)
  await start($)
  await edit($)
  expect(seen.asked).toHaveLength(0)
  expect(seen.ran).toEqual(['Edit'])
  const mine = seen.store.get(`session:${ME}`) as { touches: Record<string, { tool: string }> }
  expect(mine.touches[FILE]?.tool).toBe('Edit')
})

test('a recent edit by another session asks; "Continue" lets it through and is not asked again', async ($, on) => {
  const seen = world(on, { answer: 'Continue', others: { 'session:other-1': otherLog('other-1', NOW - 12 * MIN) } })
  await start($)
  await edit($)
  await edit($)
  expect(seen.asked).toHaveLength(1)
  expect(seen.asked[0]).toMatch(/12 minutes ago.*What should I do\?/)
  expect(seen.ran).toEqual(['Edit', 'Edit'])
})

test('"Move to a worktree" refuses the edit and tells the model to use EnterWorktree', async ($, on) => {
  const seen = world(on, { answer: 'Move to a worktree', others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await start($)
  const result = await edit($)
  expect(denied(result)).toMatch(/EnterWorktree/)
  expect(seen.ran).toHaveLength(0)
})

test('"Cancel" and a dismissed question both refuse the edit', async ($, on) => {
  const seen = world(on, { answer: 'dismiss', others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await start($)
  expect(denied(await edit($))).toMatch(/cancelled/)
  expect(seen.ran).toHaveLength(0)
})

test('touches older than the window are ignored and their logs cleaned up', async ($, on) => {
  const seen = world(on, { others: { 'session:old': otherLog('old', NOW - 45 * MIN) } })
  await start($)
  await edit($)
  expect(seen.asked).toHaveLength(0)
  expect(seen.store.has('session:old')).toBe(false)
})

test('sessions that already ended do not count by default, but do when configured', async ($, on) => {
  const seen = world(on, { others: { 'session:closed': otherLog('closed', NOW - 3 * MIN, { endedAt: NOW - MIN }) } })
  await start($)
  await edit($)
  expect(seen.asked).toHaveLength(0)
})

const INCLUDE_ENDED: PluginOptions = { includeEndedSessions: true }
test('includeEndedSessions asks about sessions that closed', { options: INCLUDE_ENDED }, async ($, on) => {
  const seen = world(on, { others: { 'session:closed': otherLog('closed', NOW - 3 * MIN, { endedAt: NOW - MIN }) } })
  await start($)
  await edit($)
  expect(seen.asked).toHaveLength(1)
  expect(seen.asked[0]).toMatch(/already closed/)
})

test('with nobody at the prompt the edit is refused with a worktree hint, never asked', async ($, on) => {
  const seen = world(on, { others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await start($, false)
  expect(denied(await edit($))).toMatch(/nobody is available to ask.*EnterWorktree/)
  expect(seen.asked).toHaveLength(0)
})

test('a desktop-app session (started by the SDK, the app attaching afterwards) asks instead of refusing once the app joins', async ($, on) => {
  const seen = world(on, { answer: 'Continue', others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await $.session.start({ cwd: '/Users/me/code/acme/app', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  expect(denied(await edit($))).toBe('')
  expect(seen.asked).toHaveLength(1)
  expect(seen.ran).toEqual(['Edit'])
})

test('a mod loaded into a desktop-app session already attached (no attach event to come) asks instead of refusing', async ($, on) => {
  const seen = world(on, { answer: 'Continue', others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await $.session.start({ cwd: '/Users/me/code/acme/app', surface: 'desktop', isInteractive: false })
  expect(denied(await edit($))).toBe('')
  expect(seen.asked).toHaveLength(1)
  expect(seen.ran).toEqual(['Edit'])
})

test('once the desktop app leaves, a colliding edit is refused again without asking', async ($, on) => {
  const seen = world(on, { others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await $.session.start({ cwd: '/Users/me/code/acme/app', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await $.session.detach({ surface: 'desktop', clientId: 'desktop:default', reason: 'detach' })
  expect(denied(await edit($))).toMatch(/nobody is available to ask/)
  expect(seen.asked).toHaveLength(0)
})

test('a terminal joining a -p run does not make it attended: still refused, never asked', async ($, on) => {
  const seen = world(on, { others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await start($, false)
  await $.session.attach({ surface: 'terminal', clientId: 'terminal:1' })
  expect(denied(await edit($))).toMatch(/nobody is available to ask/)
  expect(seen.asked).toHaveLength(0)
})

const ALLOW_HEADLESS: PluginOptions = { headlessAction: 'allow' }
test('headlessAction "allow" lets a headless edit through', { options: ALLOW_HEADLESS }, async ($, on) => {
  const seen = world(on, { others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await start($, false)
  await edit($)
  expect(seen.ran).toEqual(['Edit'])
})

test('tools outside the list are not touched', async ($, on) => {
  const seen = world(on, { others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await start($)
  await $.tool.call({ tool: 'Read', tool_use_id: 't-read', file_path: FILE })
  expect(seen.asked).toHaveLength(0)
  expect(seen.store.has(`session:${ME}`)).toBe(false)
})

test('session end marks this session closed; /collisions lists the other sessions', async ($, on) => {
  const seen = world(on, { others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await start($)
  await $.tool.call({ tool: 'Write', tool_use_id: 't-w', file_path: '/Users/me/code/acme/new.md', content: 'x' })
  const out = await $.command.run({ command: 'collisions', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
  expect(String((out as { text?: string }).text)).toMatch(/Session other-1 · ~\/code\/acme/)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: ME, resume: { sessionId: ME } as never })
  const mine = seen.store.get(`session:${ME}`) as { endedAt?: number }
  expect(mine.endedAt).toBe(NOW)
})

test('"Cancel" refuses the edit and tells the model not to retry', async ($, on) => {
  const seen = world(on, { answer: 'Cancel', others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await start($)
  expect(denied(await edit($))).toMatch(/cancelled.*Do not retry/)
  expect(seen.ran).toHaveLength(0)
})

test('a newer edit by the other session after "Continue" asks again', async ($, on) => {
  const seen = world(on, { answer: 'Continue', others: { 'session:other-1': otherLog('other-1', NOW - 5 * MIN) } })
  await start($)
  await edit($)
  await seen.clock.advance(2 * MIN)
  seen.store.set('session:other-1', otherLog('other-1', NOW + MIN))
  await edit($)
  expect(seen.asked).toHaveLength(2)
})
