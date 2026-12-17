// Pure logic of cache-keeper: configuration, the prompt-cache clock, the meter
// label, warnings and the handoff texts. No `$` here.

export type Ttl = '1h' | '5m'

export type Config = {
  cacheTtl: Ttl
  cacheWarnMs: number
  contextWarnPercent: number
  rateWarnPercent: number
  showMeter: boolean
  handoffFolder: string
}

type Options = Readonly<Record<string, string | number | boolean | readonly string[]>>

function num(options: Options, key: string, fallback: number): number {
  const value = options[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function readConfig(options: Options): Config {
  return {
    cacheTtl: options.cacheTtl === '5m' ? '5m' : '1h',
    cacheWarnMs: num(options, 'cacheWarnMinutes', 5) * 60_000,
    contextWarnPercent: num(options, 'contextWarnPercent', 80),
    rateWarnPercent: num(options, 'rateWarnPercent', 80),
    showMeter: options.showMeter !== false,
    handoffFolder: typeof options.handoffFolder === 'string' ? options.handoffFolder.trim().replace(/\/+$/, '') : '',
  }
}

export function ttlMs(ttl: Ttl): number {
  return ttl === '5m' ? 5 * 60_000 : 60 * 60_000
}

/** The warning lead, never more than half the cache lifetime. */
export function warnLeadMs(cfg: Config, ttl: Ttl): number {
  return Math.min(cfg.cacheWarnMs, ttlMs(ttl) / 2)
}

/** What the person sees from the usage figures; the engine's shapes, narrowed to what is drawn. */
export type Usage = {
  startedAt: number
  context: { tokens?: number; window: number; percent?: number }
  rateLimits: readonly { kind: string; percentUsed: number; resetsAt?: string }[]
  cost?: { usd: number }
}

export type CacheState =
  | { kind: 'unknown' }
  | { kind: 'working' }
  | { kind: 'warm'; remainingMs: number }
  | { kind: 'expired'; sinceMs: number }

/** The prompt cache's state: warm while a turn runs and for one lifetime after the last one ended. */
export function cacheState(lastActivity: number | null, isWorking: boolean, now: number, ttl: Ttl): CacheState {
  if (isWorking) return { kind: 'working' }
  if (lastActivity === null) return { kind: 'unknown' }
  const remainingMs = lastActivity + ttlMs(ttl) - now
  return remainingMs > 0 ? { kind: 'warm', remainingMs } : { kind: 'expired', sinceMs: -remainingMs }
}

export function clock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

export function minutes(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  return m === 1 ? '1 min' : `${m} min`
}

export function tokens(n: number | undefined): string {
  if (n === undefined) return '—'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(n)
}

export function rateName(kind: string): string {
  if (kind === 'five_hour') return '5h'
  if (kind === 'seven_day') return '7d'
  if (kind === 'spend_limit') return 'spend'
  return kind.replace(/_/g, ' ')
}

/** Local "HH:MM", or "Day HH:MM" when the reset is not today. */
export function resetTime(iso: string | undefined, now: number): string {
  if (!iso) return ''
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  const hhmm = `${pad(at.getHours())}:${pad(at.getMinutes())}`
  const today = new Date(now)
  const sameDay = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate()
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  return sameDay ? hhmm : `${days[at.getDay()]} ${hhmm}`
}

/** The short label added to the mode labels under the prompt. */
export function meterLabel(usage: Usage | null, cache: CacheState, ttl: Ttl): string {
  const parts: string[] = []
  if (usage?.context.percent !== undefined) parts.push(`ctx ${Math.round(usage.context.percent)}%`)
  for (const limit of usage?.rateLimits ?? []) parts.push(`${rateName(limit.kind)} ${Math.round(limit.percentUsed)}%`)
  if (cache.kind === 'warm') parts.push(`cache ${ttl === '5m' ? clock(cache.remainingMs) : minutes(cache.remainingMs)}`)
  if (cache.kind === 'expired') parts.push('cache cold')
  return parts.join(' · ')
}

export type Alert = { key: string; text: string; isPersistent?: boolean }

/** Every warning that holds now; each key names one occurrence, so a repeat is skipped. */
export function alerts(usage: Usage | null, cache: CacheState, lastActivity: number | null, cfg: Config, ttl: Ttl, now: number): Alert[] {
  const out: Alert[] = []
  if (cache.kind === 'warm' && cache.remainingMs <= warnLeadMs(cfg, ttl) && lastActivity !== null) {
    out.push({
      key: `cache:${lastActivity}`,
      text: `This session's cache expires in ${minutes(cache.remainingMs)}. If you are going to continue, type now; otherwise run /handoff.`,
      isPersistent: true,
    })
  }
  const percent = usage?.context.percent
  if (usage && percent !== undefined && percent >= cfg.contextWarnPercent) {
    out.push({
      key: `ctx:${usage.startedAt}:${cfg.contextWarnPercent}`,
      text: `Context at ${Math.round(percent)}%: it will be compacted soon. /handoff leaves a summary and starts clean.`,
    })
  }
  for (const limit of usage?.rateLimits ?? []) {
    if (limit.percentUsed >= cfg.rateWarnPercent) {
      out.push({
        key: `rate:${limit.kind}:${limit.resetsAt ?? ''}`,
        text: `Plan limit ${rateName(limit.kind)} at ${Math.round(limit.percentUsed)}%${limit.resetsAt ? ` (resets ${resetTime(limit.resetsAt, now)})` : ''}.`,
      })
    }
  }
  return out
}

/** The status line while idle: the countdown inside the warning window, or how cold the cache is. */
export function statusText(cache: CacheState, usage: Usage | null, cfg: Config, ttl: Ttl): string | undefined {
  if (cache.kind === 'warm' && cache.remainingMs <= warnLeadMs(cfg, ttl)) return `cache expires in ${clock(cache.remainingMs)} · /handoff`
  if (cache.kind === 'expired') return `cache expired: the next message reloads ~${tokens(usage?.context.tokens)} tokens`
  return undefined
}

export function bar(percent: number, width: number): string {
  const cells = Math.max(4, width)
  const filled = Math.min(cells, Math.round((Math.max(0, Math.min(100, percent)) / 100) * cells))
  return '█'.repeat(filled) + '░'.repeat(cells - filled)
}

export const HANDOFF_PROMPT = [
  'Write a handoff of this session so that a new session, without this history, can continue the work.',
  'In the language of the conversation, in Markdown, with these sections and nothing else:',
  '## Goal — what was asked, in two or three lines.',
  '## Status — what is done and verified, what is half done (with branches, PRs and commits if any).',
  '## Decisions — what the user decided or approved, and what was forbidden or ruled out.',
  '## Files — paths touched or relevant.',
  '## Next steps — an ordered list, the first one actionable now.',
  '## Open questions — what must still be asked of the user.',
  'Only facts from this conversation; invent nothing. At most 400 words. Do not include secrets or tokens.',
].join('\n')

export function handoffFileName(now: number, sessionId: string): string {
  const d = new Date(now)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}-${sessionId.slice(0, 8)}.md`
}

export function handoffFile(summary: string, cwd: string, sessionId: string, now: number): string {
  return [`<!-- cache-keeper handoff · session ${sessionId} · ${new Date(now).toISOString()} · ${cwd} -->`, '', summary.trim(), ''].join('\n')
}

/** What lands in the prompt box of the clean session, for the person to review and send. */
export function handoffMessage(path: string, summary: string): string {
  return [`Resume the work of the previous session. Handoff (saved to ${path}):`, '', summary.trim()].join('\n')
}

export function confirmQuestion(folder: string, cache: CacheState, usage: Usage | null): string {
  const cold = cache.kind === 'expired' ? ` The cache is cold: the summary rereads the whole conversation (~${tokens(usage?.context.tokens)} tokens).` : ''
  return `I will ask for a summary of this session, save it in ${folder} and clear the conversation with /clear. Then I will leave the summary in the prompt for you to review.${cold} Continue?`
}
