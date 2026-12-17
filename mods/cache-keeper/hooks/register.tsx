import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import {
  type Config,
  type Ttl,
  type Usage,
  HANDOFF_PROMPT,
  alerts,
  bar,
  cacheState,
  clock,
  confirmQuestion,
  handoffFile,
  handoffFileName,
  handoffMessage,
  meterLabel,
  minutes,
  rateName,
  readConfig,
  resetTime,
  statusText,
  tokens,
  ttlMs,
} from './lib/meter'

const PANE = 'cache-keeper'
const STORE_TTL = 'ttl'
const STORE_SEEN = 'seen'
const REFRESH_MS = 15_000
const LABEL_GO = 'Hand off'
const LABEL_STOP = 'Cancel'

type Ctx = {
  cfg: Config
  /** The cache lifetime in force: learned from a model switch, else the configured one. */
  ttl: Ttl
  usage: Usage | null
  /** When the main loop's last turn ended; null until one has. */
  lastActivity: number | null
  isWorking: boolean
  /** Someone at the REPL's prompt, as the start event says. */
  isInteractive: boolean
  /** Ids of the person's clients (desktop app, phone, VS Code) attached after the start and not yet gone. */
  attached: Set<string>
  isHandingOff: boolean
  /** The status line as last set, so an unchanged one is not sent again. */
  lastStatus: string | undefined
  cwd: string
  /** Alert keys already shown in this session. */
  shown: Set<string>
}

async function refresh($: EngineInterface, ctx: Ctx): Promise<void> {
  try {
    ctx.usage = (await $.session.usage()) as Usage
  } catch {
    // Keep the last reading.
  }
  await check($, ctx)
  $.ui.invalidate('ui.render')
}

/** Toasts each new warning once and keeps the status line in step with the cache. */
async function check($: EngineInterface, ctx: Ctx): Promise<void> {
  const now = await $.clock.now()
  const cache = cacheState(ctx.lastActivity, ctx.isWorking, now, ctx.ttl)
  const current = alerts(ctx.usage, cache, ctx.lastActivity, ctx.cfg, ctx.ttl, now)
  // Plan-limit warnings are shared by every session, so they are remembered across sessions.
  let seen: Record<string, number> = {}
  try {
    seen = ((await $.store.get(STORE_SEEN)) as Record<string, number> | undefined) ?? {}
  } catch {
    seen = {}
  }
  let isSeenChanged = false
  for (const alert of current) {
    const isShared = alert.key.startsWith('rate:')
    if (ctx.shown.has(alert.key) || (isShared && seen[alert.key] !== undefined)) continue
    ctx.shown.add(alert.key)
    if (isShared) {
      seen[alert.key] = now
      isSeenChanged = true
    }
    $.ui.toast(alert.text, { timeoutMs: 10_000 })
  }
  if (isSeenChanged) {
    for (const [key, at] of Object.entries(seen)) if (now - at > 8 * 86_400_000) delete seen[key]
    try {
      await $.store.set(STORE_SEEN, seen)
    } catch {
      // A failed write only risks one repeated toast.
    }
  }
  const status = statusText(cache, ctx.usage, ctx.cfg, ctx.ttl)
  if (status !== ctx.lastStatus) {
    ctx.lastStatus = status
    $.ui.status(status)
  }
}

async function learnTtl($: EngineInterface, ctx: Ctx, ttl: unknown): Promise<void> {
  if (ttl !== '1h' && ttl !== '5m') return
  ctx.ttl = ttl
  try {
    await $.store.set(STORE_TTL, ttl)
  } catch {
    // Falls back to the configured lifetime next session.
  }
}

async function handoffFolder($: EngineInterface, ctx: Ctx): Promise<string> {
  if (ctx.cfg.handoffFolder.startsWith('/')) return ctx.cfg.handoffFolder
  const home = (await $.env.get('HOME')) ?? ''
  return home === '' ? '' : `${home}/.claude/handoffs`
}

/** Surfaces a person reads and answers on. Any other kind (a future one included) counts as nobody. */
const HUMAN_SURFACES: ReadonlySet<string> = new Set(['desktop', 'mobile', 'vscode'])

/**
 * Whether a person can confirm now: someone at the REPL's prompt, or a person's surface attached
 * (the desktop app, which starts the session through the SDK with `isInteractive` false and
 * joins as a surface afterwards; a phone; VS Code). A `-p` run has neither. Read again at each
 * use, so a mod loaded into a session the app was already attached to works and a client that
 * left no longer counts; an unreadable roster counts as nobody.
 */
async function attended($: EngineInterface, ctx: Ctx): Promise<boolean> {
  if (ctx.isInteractive || ctx.attached.size > 0) return true
  try {
    return (await $.session.surfaces()).some(s => HUMAN_SURFACES.has(s))
  } catch {
    return false
  }
}

/** Summarise the session, save it, clear the conversation and leave the summary in the prompt box. */
async function handoff($: EngineInterface, ctx: Ctx): Promise<void> {
  if (ctx.isHandingOff) return
  if (!(await attended($, ctx))) return
  if (ctx.isWorking) {
    $.ui.toast('Wait for Claude to finish this turn, then press Hand off again.')
    return
  }
  ctx.isHandingOff = true
  try {
    const folder = await handoffFolder($, ctx)
    if (folder === '') {
      $.ui.toast('I do not know where to save the handoff: set the folder in /config (cache-keeper).')
      return
    }
    const now = await $.clock.now()
    const cache = cacheState(ctx.lastActivity, ctx.isWorking, now, ctx.ttl)
    let answer = ''
    try {
      answer = await $.ui.ask(confirmQuestion(folder, cache, ctx.usage), { header: 'Handoff', options: [LABEL_GO, LABEL_STOP] })
    } catch {
      return
    }
    if (answer !== LABEL_GO) return

    $.ui.toast('Summarising the session…')
    const result = await $.model.fork({ prompt: HANDOFF_PROMPT })
    if (!result.isAnswered) {
      const why = result.reason === 'nothing-to-fork' ? 'there is no conversation to summarise yet' : `the model did not answer (${result.reason})`
      $.ui.toast(`Handoff not done: ${why}. Nothing was deleted.`)
      return
    }
    const sessionId = await $.session.id()
    const path = `${folder}/${handoffFileName(now, sessionId)}`
    try {
      await $.fs.write(path, handoffFile(result.text, ctx.cwd, sessionId, now))
    } catch (error) {
      $.ui.toast(`Could not save the handoff (${error instanceof Error ? error.message : String(error)}). Nothing was deleted.`)
      return
    }
    try {
      await $.command.run({ command: 'clear' })
    } catch (error) {
      $.ui.toast(`Summary saved to ${path}, but the conversation could not be cleared: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    ctx.lastActivity = null
    ctx.usage = null
    ctx.shown.clear()
    const filled = await $.prompt.fill({ text: handoffMessage(path, result.text) })
    $.ui.toast(filled.isFilled ? 'Handoff ready: review the message in the prompt and press Enter.' : `Conversation cleared. The summary is in ${path}.`, { timeoutMs: 10_000 })
    await refresh($, ctx)
  } finally {
    ctx.isHandingOff = false
  }
}

export const register: Register = (on, options) => {
  const cfg = readConfig(options)
  const ctx: Ctx = {
    cfg,
    ttl: cfg.cacheTtl,
    usage: null,
    lastActivity: null,
    isWorking: false,
    isInteractive: true,
    attached: new Set(),
    isHandingOff: false,
    lastStatus: undefined,
    cwd: '',
    shown: new Set(),
  }

  on('session.start', async ($, e, next) => {
    ctx.cwd = e.cwd
    ctx.isInteractive = e.isInteractive
    await $.command.register({ name: 'cache', description: 'Context, plan limits, cost and prompt cache of this session', immediate: true })
    await $.command.register({ name: 'handoff', description: 'Summarise the session, save it and start a clean conversation' })
    try {
      const learned = await $.store.get(STORE_TTL)
      if (learned === '1h' || learned === '5m') ctx.ttl = learned
    } catch {
      // Keep the configured lifetime.
    }
    $.clock.every(REFRESH_MS, () => {
      void refresh($, ctx)
    })
    $.clock.after(1, () => {
      void refresh($, ctx)
    })

    return next(e)
  })

  // The desktop app (or a phone) joins after the start: while it stays there is someone to confirm.
  on('session.attach', async ($, e, next) => {
    if (HUMAN_SURFACES.has(e.surface)) ctx.attached.add(e.clientId)
    return next(e)
  })

  on('session.detach', async ($, e, next) => {
    ctx.attached.delete(e.clientId)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    ctx.isWorking = true
    if (ctx.lastStatus !== undefined) {
      ctx.lastStatus = undefined
      $.ui.status(undefined)
    }
    $.ui.invalidate('ui.render')

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) {
      ctx.isWorking = false
      ctx.lastActivity = await $.clock.now()
      await refresh($, ctx)
    }

    return result
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      ctx.lastActivity = null
      ctx.usage = null
      ctx.isWorking = false
      ctx.shown.clear()
    }

    return next(e)
  })

  // The engine says the real cache lifetime when the model is switched.
  on('classic.PreModelSwitch', async ($, e, next) => {
    await learnTtl($, ctx, (e as { cache_ttl?: unknown }).cache_ttl)

    return next(e)
  }).catch(($, e, next) => next(e)) // never stands in the way of a model switch

  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    if (!ctx.cfg.showMeter) return next(e)
    const now = await $.clock.now()
    const label = meterLabel(ctx.usage, cacheState(ctx.lastActivity, ctx.isWorking, now, ctx.ttl), ctx.ttl)
    if (label === '') return next(e)

    return next({ ...e, props: { ...e.props, modes: [...e.props.modes, label] } })
  })

  on('command.run', { command: 'cache' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Cache and limits' })
    void refresh($, ctx)

    return {}
  })

  on('command.run', { command: 'handoff' }, async $ => {
    if (!(await attended($, ctx))) return { text: 'The handoff needs someone at the prompt to confirm it.' }
    // A command hook cannot run /clear itself (it would wait on its own turn), so the handoff runs just after.
    $.clock.after(1, () => {
      void handoff($, ctx)
    })

    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const now = await $.clock.now()
    const width = e.props.bodyColumns
    const usage = ctx.usage
    const cache = cacheState(ctx.lastActivity, ctx.isWorking, now, ctx.ttl)
    const barWidth = Math.max(10, Math.min(40, width - 24))
    const rows: RenderChildren[] = []

    const percent = usage?.context.percent
    rows.push(
      <Text key="ctx-h" bold>
        Context
      </Text>,
      <Text key="ctx" wrap="truncate-end" color={percent !== undefined && percent >= ctx.cfg.contextWarnPercent ? 'yellow' : undefined}>
        {percent === undefined ? 'No reading yet.' : `${bar(percent, barWidth)} ${Math.round(percent)}% · ${tokens(usage?.context.tokens)} of ${tokens(usage?.context.window)}`}
      </Text>,
    )

    rows.push(
      <Text key="rate-h" bold>
        Plan limits
      </Text>,
    )
    if (!usage || usage.rateLimits.length === 0) rows.push(<Text key="rate-none" dimColor>No reading (appears after the first reply, subscriptions only).</Text>)
    for (const limit of usage?.rateLimits ?? []) {
      rows.push(
        <Text key={`rate-${limit.kind}`} wrap="truncate-end" color={limit.percentUsed >= ctx.cfg.rateWarnPercent ? 'yellow' : undefined}>
          {`${rateName(limit.kind).padEnd(5)} ${bar(limit.percentUsed, barWidth)} ${Math.round(limit.percentUsed)}%${limit.resetsAt ? ` · resets ${resetTime(limit.resetsAt, now)}` : ''}`}
        </Text>,
      )
    }

    rows.push(
      <Text key="cost-h" bold>
        Session cost
      </Text>,
      <Text key="cost" dimColor={usage?.cost === undefined}>
        {usage?.cost === undefined ? 'No data.' : `$${usage.cost.usd.toFixed(2)} at API prices (a subscription is not billed separately)`}
      </Text>,
    )

    const cacheLine =
      cache.kind === 'working'
        ? 'Active: Claude is working.'
        : cache.kind === 'warm'
          ? `Expires in ${ctx.ttl === '5m' ? clock(cache.remainingMs) : minutes(cache.remainingMs)} (lasts ${ctx.ttl === '5m' ? '5 min' : '1 h'} after the last reply).`
          : cache.kind === 'expired'
            ? `Expired ${minutes(cache.sinceMs)} ago: the next message reloads ~${tokens(usage?.context.tokens)} tokens.`
            : 'No data until the first turn ends.'
    const isCacheWarning = cache.kind === 'expired' || (cache.kind === 'warm' && cache.remainingMs <= Math.min(ctx.cfg.cacheWarnMs, ttlMs(ctx.ttl) / 2))
    rows.push(
      <Text key="cache-h" bold>
        Prompt cache
      </Text>,
      <Text key="cache" wrap="wrap" color={isCacheWarning ? 'yellow' : undefined}>
        {cacheLine}
      </Text>,
    )

    return (
      <Box flexDirection="column" width={width} gap={0}>
        {rows}
        <Box flexDirection="row" gap={2} marginTop={1} flexWrap="wrap">
          <Button
            key="handoff"
            hotkey="h"
            variant="primary"
            label={ctx.isHandingOff ? 'Handing off…' : 'Hand off and clear'}
            onPress={() => {
              void handoff($, ctx)
            }}
          />
          <Button
            key="refresh"
            hotkey="r"
            label="Refresh"
            onPress={() => {
              void refresh($, ctx)
            }}
          />
        </Box>
        <Text dimColor wrap="wrap">
          Hand off: summarises the session, saves it to a file, clears the conversation and leaves the summary in the prompt for you to review.
        </Text>
      </Box>
    )
  })
}
