import { expect, test } from 'claude-code/testing'

import { type Usage, alerts, bar, cacheState, clock, handoffFileName, meterLabel, readConfig, resetTime, statusText, warnLeadMs } from '../hooks/lib/meter'

const MIN = 60_000
const NOW = new Date(2026, 9, 8, 16, 0, 0).getTime()
const cfg = readConfig({})

const usage: Usage = {
  startedAt: NOW - 90 * MIN,
  context: { tokens: 84_000, window: 200_000, percent: 42 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: 30.5, resetsAt: new Date(2026, 9, 8, 18, 30).toISOString() },
    { kind: 'seven_day', percentUsed: 10, resetsAt: new Date(2026, 9, 13, 9, 0).toISOString() },
  ],
  cost: { usd: 3.4 },
}

test('defaults: 1h cache, warn 5 min before, 80% context and plan limits, meter on', () => {
  expect(cfg.cacheTtl).toBe('1h')
  expect(cfg.cacheWarnMs).toBe(5 * MIN)
  expect(cfg.contextWarnPercent).toBe(80)
  expect(cfg.rateWarnPercent).toBe(80)
  expect(cfg.showMeter).toBe(true)
})

test('the cache is warm for one lifetime after the last turn, unknown before any, live while working', () => {
  expect(cacheState(null, false, NOW, '1h')).toEqual({ kind: 'unknown' })
  expect(cacheState(NOW - 10 * MIN, true, NOW, '1h')).toEqual({ kind: 'working' })
  expect(cacheState(NOW - 10 * MIN, false, NOW, '1h')).toEqual({ kind: 'warm', remainingMs: 50 * MIN })
  expect(cacheState(NOW - 7 * MIN, false, NOW, '5m')).toEqual({ kind: 'expired', sinceMs: 2 * MIN })
})

test('the warning lead never exceeds half the lifetime', () => {
  expect(warnLeadMs(cfg, '1h')).toBe(5 * MIN)
  expect(warnLeadMs(cfg, '5m')).toBe(2.5 * MIN)
})

test('meter label reads context, plan limits and cache', () => {
  expect(meterLabel(usage, { kind: 'warm', remainingMs: 41 * MIN }, '1h')).toBe('ctx 42% · 5h 31% · 7d 10% · cache 41 min')
  expect(meterLabel(usage, { kind: 'warm', remainingMs: 192_000 }, '5m')).toBe('ctx 42% · 5h 31% · 7d 10% · cache 3:12')
  expect(meterLabel(usage, { kind: 'expired', sinceMs: MIN }, '1h')).toBe('ctx 42% · 5h 31% · 7d 10% · cache cold')
  expect(meterLabel(null, { kind: 'unknown' }, '1h')).toBe('')
})

test('alerts: cache inside the warning window, full context, plan limit; each with a stable key', () => {
  const full: Usage = { ...usage, context: { ...usage.context, percent: 85 }, rateLimits: [{ kind: 'five_hour', percentUsed: 92, resetsAt: '2026-10-08T16:30:00.000Z' }] }
  const last = NOW - 56 * MIN
  const list = alerts(full, cacheState(last, false, NOW, '1h'), last, cfg, '1h', NOW)
  expect(list.map(a => a.key)).toEqual([`cache:${last}`, `ctx:${usage.startedAt}:80`, 'rate:five_hour:2026-10-08T16:30:00.000Z'])
  expect(list[0]?.text).toMatch(/expires in 4 min/)
  expect(alerts(usage, cacheState(NOW - 10 * MIN, false, NOW, '1h'), NOW - 10 * MIN, cfg, '1h', NOW)).toHaveLength(0)
})

test('status line: countdown inside the window, re-load size once cold, nothing otherwise', () => {
  expect(statusText({ kind: 'warm', remainingMs: 4 * MIN }, usage, cfg, '1h')).toBe('cache expires in 4:00 · /handoff')
  expect(statusText({ kind: 'expired', sinceMs: MIN }, usage, cfg, '1h')).toBe('cache expired: the next message reloads ~84k tokens')
  expect(statusText({ kind: 'warm', remainingMs: 30 * MIN }, usage, cfg, '1h')).toBeUndefined()
  expect(statusText({ kind: 'working' }, usage, cfg, '1h')).toBeUndefined()
})

test('helpers: clock, bar, reset time, handoff file name', () => {
  expect(clock(192_000)).toBe('3:12')
  expect(bar(50, 10)).toBe('█████░░░░░')
  expect(resetTime(new Date(2026, 9, 8, 18, 30).toISOString(), NOW)).toBe('18:30')
  expect(resetTime(new Date(2026, 9, 13, 9, 0).toISOString(), NOW)).toBe('Tue 09:00')
  expect(handoffFileName(NOW, 'abcdef123456')).toBe('2026-10-08-1600-abcdef12.md')
})
