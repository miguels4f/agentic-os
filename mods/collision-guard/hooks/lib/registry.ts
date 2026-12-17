// Pure logic of collision-guard: the shared log of which session touched
// which file, and the texts shown to the person and the model. No `$` here.

/** One session's own log, stored under `session:<id>`; only that session writes it. */
export type SessionLog = {
  sessionId: string
  cwd: string
  updatedAt: number
  endedAt?: number
  /** Real path of each file touched → when and with which tool, latest only. */
  touches: Record<string, { at: number; tool: string }>
}

export type Collision = {
  sessionId: string
  cwd: string
  at: number
  tool: string
  isEnded: boolean
}

export type Choice = 'continue' | 'worktree' | 'cancel'

export const KEY_PREFIX = 'session:'
export const LABELS = { continue: 'Continue', worktree: 'Move to a worktree', cancel: 'Cancel' } as const

export type Config = {
  windowMs: number
  tools: string[]
  headlessAction: 'deny' | 'allow'
  includeEndedSessions: boolean
}

type Options = Readonly<Record<string, string | number | boolean | readonly string[]>>

export function readConfig(options: Options): Config {
  const minutes = typeof options.windowMinutes === 'number' && options.windowMinutes > 0 ? options.windowMinutes : 30
  const tools = typeof options.tools === 'string' ? options.tools : 'Edit,Write,NotebookEdit'
  return {
    windowMs: minutes * 60_000,
    tools: tools
      .split(',')
      .map(t => t.trim())
      .filter(t => t !== ''),
    headlessAction: options.headlessAction === 'allow' ? 'allow' : 'deny',
    includeEndedSessions: options.includeEndedSessions === true,
  }
}

export function keyOf(sessionId: string): string {
  return `${KEY_PREFIX}${sessionId}`
}

export function emptyLog(sessionId: string, cwd: string, now: number): SessionLog {
  return { sessionId, cwd, updatedAt: now, touches: {} }
}

/** The file path a guarded tool call writes, or null for a call that names none. */
export function targetPath(input: Record<string, unknown>): string | null {
  const path = input.file_path ?? input.notebook_path
  return typeof path === 'string' && path.startsWith('/') ? path : null
}

/** Drops touches older than the window; the log itself is stale when none remain. */
export function prune(log: SessionLog, now: number, windowMs: number): SessionLog {
  const touches: SessionLog['touches'] = {}
  for (const [path, touch] of Object.entries(log.touches)) if (now - touch.at < windowMs) touches[path] = touch
  return { ...log, touches }
}

export function isStale(log: SessionLog, now: number, windowMs: number): boolean {
  return now - log.updatedAt >= windowMs || Object.keys(prune(log, now, windowMs).touches).length === 0
}

export function recordTouch(log: SessionLog, path: string, tool: string, now: number, windowMs: number): SessionLog {
  const pruned = prune(log, now, windowMs)
  return { ...pruned, updatedAt: now, touches: { ...pruned.touches, [path]: { at: now, tool } } }
}

/** Other sessions that touched `path` within the window, newest first. */
export function collisionsFor(
  logs: readonly SessionLog[],
  mySessionId: string,
  path: string,
  now: number,
  cfg: Pick<Config, 'windowMs' | 'includeEndedSessions'>,
): Collision[] {
  const out: Collision[] = []
  for (const log of logs) {
    if (log.sessionId === mySessionId) continue
    const isEnded = log.endedAt !== undefined
    if (isEnded && !cfg.includeEndedSessions) continue
    const touch = log.touches[path]
    if (!touch || now - touch.at >= cfg.windowMs) continue
    out.push({ sessionId: log.sessionId, cwd: log.cwd, at: touch.at, tool: touch.tool, isEnded })
  }
  return out.sort((a, b) => b.at - a.at)
}

export function choiceOf(answer: string): Choice | null {
  if (answer === LABELS.continue) return 'continue'
  if (answer === LABELS.worktree) return 'worktree'
  if (answer === LABELS.cancel) return 'cancel'
  return null
}

export function tilde(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+/, '~')
}

function minutesAgo(at: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - at) / 60_000))
  return minutes === 0 ? 'less than a minute ago' : minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`
}

function who(c: Collision): string {
  return `session ${c.sessionId.slice(0, 8)} (${tilde(c.cwd)}${c.isEnded ? ', already closed' : ''})`
}

export function question(path: string, collisions: readonly Collision[], now: number): string {
  const first = collisions[0]
  if (!first) return `Edit ${tilde(path)}?`
  const others = collisions.length > 1 ? ` and ${collisions.length - 1} more session(s)` : ''
  return `Another of your sessions changed ${tilde(path)} ${minutesAgo(first.at, now)}: ${who(first)}${others}. What should I do?`
}

export function denyText(choice: 'worktree' | 'cancel' | 'headless' | 'other', path: string, collisions: readonly Collision[], now: number, answer = ''): string {
  const first = collisions[0]
  const context = first ? `${who(first)} changed ${tilde(path)} ${minutesAgo(first.at, now)}` : `another session changed ${tilde(path)}`
  switch (choice) {
    case 'worktree':
      return `collision-guard: ${context}. The user chose to move to a worktree: create one with the EnterWorktree tool (or \`git worktree add\`), read the file again there and repeat the change in that copy. Do not edit this path.`
    case 'cancel':
      return `collision-guard: ${context}. The user cancelled this edit. Do not retry it; ask them how to proceed.`
    case 'headless':
      return `collision-guard: ${context} and nobody is available to ask. To avoid overwriting that work, create a worktree with the EnterWorktree tool (or \`git worktree add\`) and repeat the change there.`
    case 'other':
      return `collision-guard: ${context}. The edit was not made. The user answered: "${answer.slice(0, 500)}".`
  }
}

export function report(mine: SessionLog | null, others: readonly SessionLog[], now: number, cfg: Pick<Config, 'windowMs' | 'includeEndedSessions'>): string {
  const minutes = Math.round(cfg.windowMs / 60_000)
  const lines = [`**collision-guard** · ${minutes} min window`]
  const live = others.filter(l => cfg.includeEndedSessions || l.endedAt === undefined)
  const myPaths = new Set(Object.keys(mine?.touches ?? {}))
  if (live.length === 0) lines.push('', 'No other session changed files inside the window.')
  for (const log of live) {
    const touches = Object.entries(log.touches).sort((a, b) => b[1].at - a[1].at)
    lines.push('', `Session ${log.sessionId.slice(0, 8)} · ${tilde(log.cwd)}${log.endedAt !== undefined ? ' · closed' : ''}`)
    for (const [path, t] of touches.slice(0, 15)) {
      lines.push(`- ${myPaths.has(path) ? '⚠ ' : ''}${tilde(path)} · ${t.tool} · ${minutesAgo(t.at, now)}`)
    }
    if (touches.length > 15) lines.push(`- and ${touches.length - 15} more`)
  }
  lines.push('', `This session changed ${myPaths.size} file(s) inside the window. ⚠ = this session changed it too.`)
  return lines.join('\n')
}
