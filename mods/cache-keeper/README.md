# cache-keeper

A Claude Code mod that shows how much of the context window, plan limit and prompt cache a session has used, warns before the prompt cache expires, and hands the session off to a clean one.

Requires Claude Code 2.1.287 or newer.

## Install

This repository is a Claude Code plugin marketplace. The commands to add it and install a mod are in the [repository README](../../README.md#claude-code-mods).

Try it without installing:

```bash
claude --plugin-dir ./mods/cache-keeper
```

## What it does

- **Meter beside the prompt:** a short label such as `ctx 42% · 5h 31% · 7d 10% · cache 41 min` next to the mode labels (context window, plan limits, time left on the prompt cache).
- **Warnings, once each:** a toast shortly before the prompt cache expires (a cold cache means the next message reloads the whole conversation), when the context window reaches a threshold, and when a plan limit (5 hours, 7 days) reaches a threshold.
- **`/cache`:** a pane with context, plan limits, the session cost at API prices (a subscription is not billed separately) and the cache countdown.
- **`/handoff`:** after you confirm, asks the model for a short summary of the session, saves it as a Markdown file, clears the conversation with `/clear`, and leaves the summary in the prompt for you to review and send. If saving or summarising fails, nothing is cleared.

## Behaviour

- `/handoff` needs someone at the prompt to confirm. In unattended runs (`claude -p`, scheduled tasks) it does nothing.
- The summary is written by the model in your current session, so it uses tokens like any other message. The saved file can contain anything the summary says: read it before sharing it.
- Plan limits appear only on a subscription, after the first reply.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `cacheTtl` | `1h` | How long the prompt cache lives after the last request (`1h` or `5m`). Learned automatically after a model switch |
| `cacheWarnMinutes` | `5` | Minutes before expiry to warn; capped at half the cache lifetime |
| `contextWarnPercent` | `80` | Warn once when the context window is this full |
| `rateWarnPercent` | `80` | Warn once per window when a plan limit reaches this percentage |
| `showMeter` | `true` | Show the label beside the prompt |
| `handoffFolder` | empty | Absolute folder for handoff files; empty means `~/.claude/handoffs` |

## Data

The mod keeps the learned cache lifetime and which warnings it already showed in Claude Code's local plugin store. It sends nothing over the network itself; the only outgoing request is the summary you confirm with `/handoff`, which goes to the model like any other message.

## Develop

```bash
cd mods/cache-keeper
claude plugin validate --strict .
claude plugin test .
```
