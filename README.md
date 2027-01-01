# claudepp

Launch interactive Claude Code sessions from the command line, without `claude -p`. Call it from a script, cron, or a systemd timer, and still answer the session from Remote Control or your terminal.

It runs on top of [Rex], a terminal multiplexer whose server keeps sessions alive without a window on screen: Rex owns the windows and blocks the Claude sessions live in. [herdr](https://herdr.dev) works too; see [Using herdr](#using-herdr).

claudepp is an unofficial, community-built tool. It is not affiliated with, endorsed by, or sponsored by Anthropic.

## Replace `claude -p`

Many tools start Claude Code with `claude -p`. If yours starts a job and leaves it to run, you can swap that call for an interactive session:

```bash
# before
claude -p 'Review the changes on this branch'

# after
claudepp launch --cwd "$PWD" --prompt 'Review the changes on this branch' -- --remote-control
```

What you get in return:

- **Permission prompts wait for you.** Unless you configure something to approve them, `claude -p` denies tool calls that need approval. An interactive session stops and asks.
- **You can answer from your phone.** Start the session with Remote Control on, as above, and permission prompts and `AskUserQuestion` questions can be answered from claude.ai or the Claude app (this needs a claude.ai plan, not an API key). You can also open the Rex session and answer in its window.
- **The session stays open.** Read what it did, then give it the next instruction in the same conversation.

claudepp does not print Claude's answer. `claudepp launch` exits once the prompt is verified as submitted and prints a JSON launch report, so a script that reads the answer from the stdout of `claude -p` cannot be swapped as is.

## Run it from cron or a systemd timer

`launch` is one command that starts a session, delivers the first prompt, and exits, so anything that can run a command can start a session.

With cron (cron starts with a minimal `PATH`, so set one that includes claudepp, rex, claude and Node.js):

```cron
PATH=/home/you/.local/bin:/usr/local/bin:/usr/bin:/bin
0 9 * * * claudepp launch --cwd /home/you/project --prompt '/standup' -- --remote-control morning-session
```

With a systemd user service and the timer that fires it:

```ini
# ~/.config/systemd/user/standup-morning.service
# If you keep the rex server in a unit of your own, point Requires=/After= at it here.

[Service]
Type=oneshot
ExecStart=/usr/bin/env claudepp launch \
  --cwd /home/you/project \
  --label morning-session \
  --prompt '/standup Take stock of what happened last night.' \
  -- \
    --model claude-sonnet-5 \
    --remote-control morning-session \
    -n morning-session
```

```ini
# ~/.config/systemd/user/standup-morning.timer
[Timer]
OnCalendar=*-*-* 09:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
systemctl --user enable --now standup-morning.timer
```

The window stays for as long as claude runs, so the session is still there — with the skill run behind it — when you get to the machine. It closes by itself when claude exits. The unit's own exit status is the startup verdict: the launch JSON goes to the journal, and a startup that could not be verified fails the unit rather than leaving a silent window.

## Requirements

- Node.js 20 or newer (no runtime dependencies)
- `rex` and `claude` on `PATH`
  - both are executed as external commands, never bundled or redistributed
- A running rex server (`rex server start`), kept resident by whatever means you prefer
  - claudepp never starts the server for you; it fails with `server-down` when none is reachable. See `claudepp explain launch-sequence` for why the line is drawn there
- A rex session to put the window in
  - with exactly one session, claudepp uses it. With none, create one with `rex new <label>`; with several, pass `--session`

To run on herdr instead, see [Using herdr](#using-herdr).

## Install

```bash
npm install -g claudepp
```

## Commands

### `launch` — start a session and deliver the first prompt

```bash
claudepp launch \
  --cwd /home/you/project \
  --session work \
  --label my-agent \
  --prompt '/summarize README.md' \
  -- \
    --model claude-sonnet-5 \
    --remote-control my-agent \
    -n my-agent
```

Everything after `--` is passed straight through to `claude`, and nothing is added to it. The session name `claude` sees (`-n`) and remote control are yours to pass; `--label` only names the rex block. Omit `--prompt` to start the session without sending anything.

`--session` says which rex session gets the new window, and can be omitted when there is exactly one. `--label` defaults to the basename of `--cwd`. `--cwd` must be an existing directory; anything else fails as `usage` before a window is created.

The success JSON carries `block`, the ID of the block claude runs in. Keep it: it is the destination for every later `send`.

### `send` — deliver text to an existing session and verify the submit

```bash
claudepp send --block "$block" 'run the tests and report failures'
claudepp send --block my-agent 'run the tests and report failures'
```

`--block` takes the `block` that `launch` printed, the label of a block, or a suffix of its ID. Inside a rex block, `$REX_BLOCK` holds the ID of that block. The value is resolved to a full block ID once, before anything is typed, and a block that does not exist or no longer runs claude fails as `agent-vanished` rather than typing anywhere. A label that two blocks share does not resolve, so prefer the ID in scripts.

Slash commands go through the same command. Anything that starts a turn is verified by waiting for the session to start working; commands that never start one (`/clear`, `/rename`, `/exit`, `/quit`) are verified by watching the input box clear instead. The caller does not have to know which is which — `send` picks the check from the text, and says which one it used.

```json
{
  "ok": true,
  "block": "block:01a2784d-af7d-793b-960c-3d9622cc8f66",
  "attempts": 1,
  "evidence": "rex-program-working",
  "trace": [
    { "attempt": 1, "stage": "alive", "ms": 41, "result": "ok" },
    { "attempt": 1, "stage": "box", "ms": 38, "result": "ok" },
    { "attempt": 1, "stage": "type", "ms": 94, "result": "ok" },
    { "attempt": 1, "stage": "enter", "ms": 199, "result": "ok" }
  ]
}
```

Every step of the run is a named stage, and `trace` records how long each one took and how it ended. `evidence` says what actually proved the submit landed.

When the submit cannot be verified, the same command returns `ok: false` with `error: "send-unverified"`, the `stage` it stopped in, and the terminal snapshot (`verify`, `sendVerdict`, `lastAgentStatus`, `boxBody`, `visibleScreen`, `programStatus`) that tells the caller whether re-firing is safe.

When the session disappears after Enter was pressed, the error is `agent-vanished-after-enter`: the prompt may have been accepted, so check before sending it again.

Every failure object carries a `hint` pointing at the topic that explains it. An agent that reads the hint can work out what to do next on its own.

```json
{
  "ok": false,
  "error": "send-unverified",
  "stage": "enter",
  "verify": "rex-program-working",
  "sendVerdict": "submitted-late",
  "hint": "claudepp explain send-protocol"
}
```

### `explain` — how each layer behaves

`claudepp explain` tells your AI agent how each layer actually behaves — the startup pipeline, the input-ready stages, the send protocol, the output contract, and the failure modes it exists to defend against. Each topic carries the stage table it covers, generated from the same registry the implementation reports `stage` and `trace` from.

```bash
claudepp explain                 # topic list
claudepp explain failure-modes   # what goes wrong, and where each defense lives
claudepp explain send-protocol   # a topic
claudepp explain send-unverified # or an error code you just received
```

## Examples

### Give a launched session its next instruction

Keep the `block` from the launch JSON and send to it later:

```bash
block=$(claudepp launch --cwd ~/your-project --prompt 'Run the tests and fix what fails.' | jq -r .block)

# later, in the same conversation
claudepp send --block "$block" 'Now summarize what you changed.'
```

## Why this needs a tool

Terminal multiplexers can type into another pane from the command line, and asking claude to "type this into the other pane" looks like it should be enough. In practice the instruction arrives on the fourth attempt, or twice, and the agent spends your tokens and your waiting time on block ids and screen dumps instead of the work. You end up checking on it because nothing seems to be happening. Two examples of what goes wrong in the Claude input box:

- **The completion menu eats your Enter.** A prompt that starts with `/review` opens the completion menu, and the Enter that should submit it only closes the menu. The body sits in the box, and sending the whole message again creates a duplicate.
- **An "empty" box is not blank.** Claude Code fills an empty input box with a dim placeholder hint, so a reader that waits for the box to clear can misread the hint as typed text and wait forever.

No single retry or sleep fixes these; each one needs its own check of the screen.

<a href="https://imgflip.com/i/ayqhq9"><img src="https://i.imgflip.com/ayqhq9.jpg" alt="Just use if statements." /></a>

claudepp runs those checks deterministically and reports the state it observed. `claudepp explain failure-modes` lists every failure mode it defends against, its mitigation, and the documentation topic for it. claude and the multiplexers change often, and claudepp is the compatibility layer that absorbs those changes.

## Try it in 60 seconds

You need `rex` and `claude` on `PATH`, a running rex server with one session (`rex new demo` creates one), and a directory you have opened claude in before (a new directory shows the workspace-trust dialog, and claudepp stops with `untrusted-workspace` rather than answer it for you).

```bash
npm install -g claudepp
claudepp launch --cwd ~/your-project --prompt 'Say hello in one sentence, then stop.'
```

A new window appears in the rex session, claude starts in it, and the prompt is typed and submitted. A few seconds later the command prints one JSON document with `ok: true` and the `block` the session lives in. Open that window and claude has already answered. Type `/exit` when you are done, and the window closes with it.

## Using herdr

[herdr](https://herdr.dev) is a terminal workspace manager for AI coding agents, and `herdr server` is its headless server. claudepp drives it when you ask for it by flag; it never guesses from the environment. You need `herdr` on `PATH` and a running `herdr server`, which claudepp does not start either.

```bash
claudepp launch --multiplexer herdr --cwd /home/you/project --agent-name my-agent --prompt '/summarize README.md'
claudepp send --agent-name my-agent 'run the tests and report failures'
claudepp send --pane "$HERDR_PANE_ID" 'run the tests and report failures'
```

What differs from rex:

- **Where it starts.** `--cwd` creates a dedicated tab. Pass `--pane <paneId>` in its place to start in a pane you created yourself; the two are mutually exclusive. Either way the pane is probed for shell readiness before anything is typed into it.
- **The name.** `--agent-name` names the herdr agent and the tab. herdr needs a name to start an agent at all, so omitting it derives one from the pane (`claudepp-w<N>-p<M>`) and labels the tab with the basename of `--cwd`.
- **The destination.** `send` takes exactly one of `--pane` or `--agent-name`. `--pane` is the handle to carry around: a canonical pane id (`w<N>:p<M>`, where each number is base32 over `123456789ABCDEFGHJKMNPQRSTVWXYZ0`, so anything past the ninth pane reads like `w1:p2K`) that stays valid across waits and retries. Inside a session `$HERDR_PANE_ID` already holds it. An agent name is looked up once and is not a handle, because its binding is released the moment claude exits.
- **The output.** `launch` prints `pane` and `agentName` in place of `block`, and `send` prints `target`. A failure carries `detection`, how herdr classified the screen, in place of `programStatus`.
- **Closing.** claudepp never closes the tab it created, and herdr keeps it after claude exits. Close it yourself when you are done.

## Migrating from h2cv

claudepp was previously published as h2cv. If you are coming from h2cv 0.5.10 or earlier, these things changed:

- The command is now claudepp instead of h2cv. The old name is not kept as an alias.
- `launch` targets Rex by default. To keep using herdr, pass `--multiplexer herdr`.
- In failure JSON, the terminal snapshot moved from paneTail to `visibleScreen`.
- A session that disappears after Enter was pressed is now reported as `agent-vanished-after-enter`, not `agent-vanished`.
- On herdr, the agent name derived when you omit `--agent-name` starts with `claudepp-` instead of h2cv-.

## Documentation

`claudepp --help` is the machine-readable catalog of every command, including the two this page does not cover: `wait-input-ready` (wait until a session can take input, without sending anything; it takes `--block` like `send`, or `--pane` / `--agent-name` on herdr) and `self-send` (a send whose target is the caller's own block or pane). `claudepp explain` without arguments lists the topics.

## Development

```bash
npm install
npm test          # vitest
npm run typecheck # tsc --noEmit over src and bin
npm run build     # emit dist/
```

Two smoke tests drive real binaries, one `claude` on `rex` and the other `claude` on `herdr`. Both are skipped unless `EXTERNAL` is set in the environment.

## License

MIT

[Rex]: https://www.superlogical.com/rex
