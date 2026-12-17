# collision-guard

A Claude Code mod for people who run several sessions at once. Before an edit, it checks whether another of your sessions changed the same file recently. If so, it asks what to do: continue, move to a worktree, or cancel.

Requires Claude Code 2.1.287 or newer.

## Install

This repository is a Claude Code plugin marketplace. The commands to add it and install a mod are in the [repository README](../../README.md#claude-code-mods).

## Try it without installing

```bash
claude --plugin-dir ./mods/collision-guard
```

Run `/collisions` to list files your other sessions changed recently.

## Behaviour

- **Scope:** `Edit`, `Write` and `NotebookEdit` calls. Shell commands that change files are not seen.
- **Who is seen:** only Claude Code sessions loading the plugin from the same folder. Other editors, other tools and your own manual edits are not seen.
- **Nobody at the prompt** (`claude -p`, scheduled runs): the edit is denied and the model is told to use a worktree. Set `headlessAction` to `allow` to change this.
- **Failures:** if the check itself fails, the edit goes through. This is a convenience guard, not a security control.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `windowMinutes` | `30` | How recent another session's edit must be to count |
| `tools` | `Edit,Write,NotebookEdit` | Tools whose edits are recorded and checked |
| `headlessAction` | `deny` | `deny` or `allow` when nobody can be asked |
| `includeEndedSessions` | `false` | Also warn about sessions that have closed |

## Data

The mod stores file paths, session ids, working folders and timestamps in Claude Code's local plugin store. Entries expire with the window. It sends nothing over the network.

## Develop

```bash
cd mods/collision-guard
claude plugin validate --strict .
claude plugin test .
```

## License

MIT. See [LICENSE](../../LICENSE).
