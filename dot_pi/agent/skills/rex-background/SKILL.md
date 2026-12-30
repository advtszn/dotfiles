---
name: rex-background
description: Run long or never-ending shell commands (dev servers, watchers, builds, test suites, log tails, migrations) in a background Rex tab instead of blocking the bash tool, then read their output, wait for them and close them. Use whenever a command would take more than about 30 seconds, keeps running, or the user wants to watch it. Needs the agent to be running inside Rex (REX_BLOCK or REX_SESSION set).
---

# Background commands in Rex tabs

The bash tool waits for a command to finish. Anything long or endless goes in its own Rex tab
instead: the user can watch it and type into it, you can read it at any time, and it keeps running
if the agent restarts.

Check first: `echo $REX_BLOCK$REX_SESSION`. If both are empty you are not inside Rex; say so and
fall back to `nohup cmd > /tmp/<name>.log 2>&1 &`.

## Start

```bash
rex run --focus=false --keep-open --label "bg: <short name>" -c <dir> --json -- <command>
```

- `--focus=false` opens a new tab in the background, so the user's view doesn't change.
- `--keep-open` keeps the tab after the command exits, so its output and exit code stay readable.
- `--label "bg: …"` names the tab; the `bg:` prefix marks it as yours.
- `-c <dir>` sets the working directory. Default is the agent's current directory.
- `--interactive` loads the user's shell startup files. Use it when the command needs their PATH
  tweaks or aliases (mise, nix, bun, pnpm).
- To put it beside the user's current view instead of a new tab, use `--split=right` (or `below`)
  with `--ratio 30`.
- The JSON output's `block_ids[0]` is the tab's block ID. Keep it; every later step uses it.

## Read

```bash
rex capture -b <block> --trim | tail -40      # latest output
rex capture -b <block> --trim | rg -i 'error|fail|warn|listening|ready'
```

Read only the tail or filtered lines. Don't dump a long log into the conversation.

## Wait for it to finish

```bash
rex wait <block> --for 10m --json             # {"exit_code": N} when it ends
```

`--for` gives up after that long without killing anything. A non-zero exit prints an error line
too; read `exit_code`. For servers and watchers, don't wait: capture until the ready line appears,
for example by retrying a capture every few seconds with a few attempts.

## Find and stop

```bash
rex block ls | rg 'bg:'                       # your background tabs
rex send-key -b <block> ctrl+c                # stop the command, keep the tab
rex block close <block>                       # close the tab (also ends the command)
```

## Rules

- Use a tab for: dev servers, `--watch` builds and tests, long builds or test suites, migrations,
  log tails, anything the user wants to watch. Keep the bash tool for short commands.
- Before starting a server, check nothing is already on its port: `lsof -i :<port>`.
- Tell the user what you started, its tab label, and how to find it.
- Close tabs you started once their result is used, unless the user is still watching or it's a
  server they're working against. Never close tabs you didn't start.
- Don't start a second copy of something already running in a `bg:` tab; reuse it.
- A command that sends, publishes, deploys or deletes still needs the user's go-ahead first, tab or
  not.
