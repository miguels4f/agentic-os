import { expect, test } from 'claude-code/testing'

import { type SessionLog, choiceOf, collisionsFor, denyText, isStale, question, readConfig, recordTouch, targetPath } from '../hooks/lib/registry'

const MIN = 60_000
const NOW = 1_800_000_000_000
const cfg = readConfig({})

function log(sessionId: string, touches: SessionLog['touches'], extra: Partial<SessionLog> = {}): SessionLog {
  return { sessionId, cwd: '/Users/me/code/acme', updatedAt: NOW - MIN, touches, ...extra }
}

test('defaults: 30 minutes, Edit/Write/NotebookEdit, deny when nobody can be asked, open sessions only', () => {
  expect(cfg.windowMs).toBe(30 * MIN)
  expect(cfg.tools).toEqual(['Edit', 'Write', 'NotebookEdit'])
  expect(cfg.headlessAction).toBe('deny')
  expect(cfg.includeEndedSessions).toBe(false)
})

test('targetPath reads file_path or notebook_path, absolute only', () => {
  expect(targetPath({ file_path: '/a/b.ts' })).toBe('/a/b.ts')
  expect(targetPath({ notebook_path: '/a/n.ipynb' })).toBe('/a/n.ipynb')
  expect(targetPath({ file_path: 'relative.ts' })).toBe(null)
  expect(targetPath({ command: 'ls' })).toBe(null)
})

test('collisionsFor finds other open sessions inside the window, newest first', () => {
  const logs = [
    log('me', { '/r/a.ts': { at: NOW - MIN, tool: 'Edit' } }),
    log('old', { '/r/a.ts': { at: NOW - 31 * MIN, tool: 'Edit' } }),
    log('b', { '/r/a.ts': { at: NOW - 10 * MIN, tool: 'Write' } }),
    log('c', { '/r/a.ts': { at: NOW - 2 * MIN, tool: 'Edit' } }),
    log('ended', { '/r/a.ts': { at: NOW - MIN, tool: 'Edit' } }, { endedAt: NOW }),
    log('other-file', { '/r/b.ts': { at: NOW - MIN, tool: 'Edit' } }),
  ]
  expect(collisionsFor(logs, 'me', '/r/a.ts', NOW, cfg).map(c => c.sessionId)).toEqual(['c', 'b'])
  expect(collisionsFor(logs, 'me', '/r/a.ts', NOW, { ...cfg, includeEndedSessions: true }).map(c => c.sessionId)).toEqual(['ended', 'c', 'b'])
})

test('recordTouch keeps the latest touch per file and drops ones past the window', () => {
  const start = log('me', { '/r/old.ts': { at: NOW - 40 * MIN, tool: 'Edit' }, '/r/a.ts': { at: NOW - 5 * MIN, tool: 'Edit' } })
  const next = recordTouch(start, '/r/a.ts', 'Write', NOW, cfg.windowMs)
  expect(next.touches).toEqual({ '/r/a.ts': { at: NOW, tool: 'Write' } })
  expect(next.updatedAt).toBe(NOW)
})

test('a log is stale once its newest touch leaves the window', () => {
  expect(isStale(log('x', { '/r/a.ts': { at: NOW - 29 * MIN, tool: 'Edit' } }, { updatedAt: NOW - 29 * MIN }), NOW, cfg.windowMs)).toBe(false)
  expect(isStale(log('x', { '/r/a.ts': { at: NOW - 31 * MIN, tool: 'Edit' } }, { updatedAt: NOW - 31 * MIN }), NOW, cfg.windowMs)).toBe(true)
})

test('question names the file, the other session and how long ago, and ends in a question mark', () => {
  const text = question(
    '/Users/me/code/acme/app/src/app.ts',
    [{ sessionId: 'abcdef1234', cwd: '/Users/me/code/acme', at: NOW - 12 * MIN, tool: 'Edit', isEnded: false }],
    NOW,
  )
  expect(text).toBe('Another of your sessions changed ~/code/acme/app/src/app.ts 12 minutes ago: session abcdef12 (~/code/acme). What should I do?')
})

test('answers map to choices; free text maps to none', () => {
  expect(choiceOf('Continue')).toBe('continue')
  expect(choiceOf('Move to a worktree')).toBe('worktree')
  expect(choiceOf('Cancel')).toBe('cancel')
  expect(choiceOf('wait a moment')).toBe(null)
})

test('deny texts tell the model what to do next', () => {
  const c = [{ sessionId: 'abcdef1234', cwd: '/x', at: NOW - MIN, tool: 'Edit', isEnded: false }]
  expect(denyText('worktree', '/x/a.ts', c, NOW)).toMatch(/EnterWorktree/)
  expect(denyText('cancel', '/x/a.ts', c, NOW)).toMatch(/Do not retry/)
  expect(denyText('headless', '/x/a.ts', c, NOW)).toMatch(/nobody is available to ask/)
})
