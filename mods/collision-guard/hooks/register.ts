import type { EngineInterface, Register } from 'claude-code'

import {
  type Collision,
  type Config,
  type SessionLog,
  KEY_PREFIX,
  LABELS,
  choiceOf,
  collisionsFor,
  denyText,
  emptyLog,
  isStale,
  keyOf,
  prune,
  question,
  readConfig,
  recordTouch,
  report,
  targetPath,
} from './lib/registry'

// Each session writes only its own `session:<id>` key in $.store and reads the
// others, so two sessions never overwrite each other's log.

type Ctx = {
  cfg: Config
  cwd: string
  /** Someone at the REPL's prompt, as the start event says. */
  isInteractive: boolean
  /** Ids of the person's clients (desktop app, phone, VS Code) attached after the start and not yet gone. */
  attached: Set<string>
  /** This session's own log, as last written. */
  mine: SessionLog | null
  /** Real path → when the person chose "Continue" for it; asked again only after a newer touch. */
  acks: Map<string, number>
}

async function realPathOf($: EngineInterface, path: string): Promise<string> {
  try {
    const stat = await $.fs.stat(path, { resolve: true })
    if (stat.realPath) return stat.realPath
  } catch {
    // A new file: resolve its folder instead.
  }
  const cut = path.lastIndexOf('/')
  if (cut <= 0) return path
  try {
    const parent = await $.fs.stat(path.slice(0, cut), { resolve: true })
    if (parent.realPath) return `${parent.realPath}/${path.slice(cut + 1)}`
  } catch {
    // Folder missing too: keep the path as given.
  }
  return path
}

function asLog(value: unknown): SessionLog | null {
  if (!value || typeof value !== 'object') return null
  const log = value as SessionLog
  return typeof log.sessionId === 'string' && typeof log.updatedAt === 'number' && log.touches && typeof log.touches === 'object' ? log : null
}

/** Every other session's log still inside the window; stale ones are deleted on the way. */
async function readOthers($: EngineInterface, ctx: Ctx, mySessionId: string, now: number): Promise<SessionLog[]> {
  const out: SessionLog[] = []
  for (const key of await $.store.keys()) {
    if (!key.startsWith(KEY_PREFIX) || key === keyOf(mySessionId)) continue
    const log = asLog(await $.store.get(key))
    if (!log || isStale(log, now, ctx.cfg.windowMs)) {
      await $.store.delete(key)
      continue
    }
    out.push(log)
  }
  return out
}

async function loadMine($: EngineInterface, ctx: Ctx, sessionId: string, now: number): Promise<SessionLog> {
  if (ctx.mine && ctx.mine.sessionId === sessionId) return ctx.mine
  const stored = asLog(await $.store.get(keyOf(sessionId)))
  return stored ?? emptyLog(sessionId, ctx.cwd, now)
}

async function remember($: EngineInterface, ctx: Ctx, sessionId: string, path: string, tool: string): Promise<void> {
  const now = await $.clock.now()
  const log = recordTouch(await loadMine($, ctx, sessionId, now), path, tool, now, ctx.cfg.windowMs)
  ctx.mine = log
  await $.store.set(keyOf(sessionId), log)
}

/** Surfaces a person reads and answers on. Any other kind (a future one included) counts as nobody. */
const HUMAN_SURFACES: ReadonlySet<string> = new Set(['desktop', 'mobile', 'vscode'])

/**
 * Whether a person can answer now: someone at the REPL's prompt, or a person's surface attached
 * (the desktop app, which starts the session through the SDK with `isInteractive` false and
 * joins as a surface afterwards; a phone; VS Code). A `-p` run has neither. Read again at each
 * decision, so a client that left no longer counts; an unreadable roster counts as nobody,
 * which keeps the headless behaviour.
 */
async function attended($: EngineInterface, ctx: Ctx): Promise<boolean> {
  if (ctx.isInteractive || ctx.attached.size > 0) return true
  try {
    return (await $.session.surfaces()).some(s => HUMAN_SURFACES.has(s))
  } catch {
    return false
  }
}

/** Null lets the edit through; a string is the deny the model reads. */
async function decide($: EngineInterface, ctx: Ctx, path: string, collisions: Collision[], now: number): Promise<string | null> {
  // Read now, not remembered: a mod loaded into a session the app was already attached to sees no
  // attach event, and an app that left must not count.
  if (!(await attended($, ctx))) return ctx.cfg.headlessAction === 'allow' ? null : denyText('headless', path, collisions, now)
  let answer: string
  try {
    answer = await $.ui.ask(question(path, collisions, now), {
      header: 'Collision',
      options: [LABELS.continue, LABELS.worktree, LABELS.cancel],
    })
  } catch {
    return denyText('cancel', path, collisions, now)
  }
  const choice = choiceOf(answer)
  if (choice === 'continue') return null
  if (choice === 'worktree' || choice === 'cancel') return denyText(choice, path, collisions, now)
  return denyText('other', path, collisions, now, answer)
}

export const register: Register = (on, options) => {
  const ctx: Ctx = { cfg: readConfig(options), cwd: '', isInteractive: true, attached: new Set(), mine: null, acks: new Map() }

  on('session.start', async ($, e, next) => {
    ctx.cwd = e.cwd
    ctx.isInteractive = e.isInteractive
    await $.command.register({
      name: 'collisions',
      description: 'Files your other sessions changed recently',
      immediate: true,
    })

    return next(e)
  })

  // The desktop app (or a phone) joins after the start: while it stays there is someone to ask.
  on('session.attach', async ($, e, next) => {
    if (HUMAN_SURFACES.has(e.surface)) ctx.attached.add(e.clientId)
    return next(e)
  })

  on('session.detach', async ($, e, next) => {
    ctx.attached.delete(e.clientId)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (!ctx.cfg.tools.includes(String(e.tool))) return next(e)
    const raw = targetPath(e as unknown as Record<string, unknown>)
    if (raw === null) return next(e)

    let sessionId = ''
    let path = raw
    try {
      sessionId = await $.session.id()
      path = await realPathOf($, raw)
      const now = await $.clock.now()
      const collisions = collisionsFor(await readOthers($, ctx, sessionId, now), sessionId, path, now, ctx.cfg)
      const newest = collisions[0]
      const ackAt = ctx.acks.get(path)
      if (newest && (ackAt === undefined || ackAt < newest.at)) {
        const verdict = await decide($, ctx, path, collisions, now)
        if (verdict !== null) return { deny: verdict }
        ctx.acks.set(path, now)
      }
    } catch (error) {
      // The guard must never block work because of its own failure.
      $.ui.log(`collision-guard: could not check ${raw}: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
    }

    const result = await next(e)
    if (sessionId !== '' && result.deny === undefined && result.isError !== true) {
      try {
        await remember($, ctx, sessionId, path, String(e.tool))
      } catch (error) {
        $.ui.log(`collision-guard: could not record ${path}: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
      }
    }

    return result
  }).catch(($, e, next) => next(e)) // a failing guard lets the edit through rather than blocking work

  on('session.end', async ($, e, next) => {
    try {
      if (ctx.mine && ctx.mine.sessionId === e.sessionId) {
        const log: SessionLog = { ...ctx.mine, endedAt: await $.clock.now() }
        ctx.mine = null
        await $.store.set(keyOf(e.sessionId), log)
      }
    } catch {
      // Ending must not wait on the log; the window expires it anyway.
    }

    return next(e)
  })

  on('command.run', { command: 'collisions' }, async $ => {
    const now = await $.clock.now()
    const sessionId = await $.session.id()
    const others = await readOthers($, ctx, sessionId, now)
    const stored = asLog(await $.store.get(keyOf(sessionId)))
    const mine = stored ? prune(stored, now, ctx.cfg.windowMs) : null

    return { text: report(mine, others, now, ctx.cfg) }
  })
}
