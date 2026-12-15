# Coding CLI Gateway: Codex + Claude Code

Claw3D can display and control **two real local coding agents** without installing
the OpenClaw runtime. The optional `cli` adapter exposes your installed **Codex**
and **Claude Code** command-line tools through the same loopback WebSocket
interface used by the 3D office.

## Prerequisites

- Node.js 20+ and `npm ci` in the Claw3D checkout.
- Install Codex CLI and Claude Code CLI *in the same Linux/WSL environment*.
- Authenticate both CLIs normally, using their own supported sign-in workflows.
- Choose an existing project directory that both agents may inspect and edit.

```bash
codex --version
claude --version
codex login status
claude auth status
```

## Run

Open two terminals **in the Claw3D checkout**. In the first:

```bash
CLAW3D_CLI_WORKSPACE=/absolute/path/to/your/project npm run cli-adapter
```

In the second:

```bash
npm run dev
```

Open `http://localhost:3000`, select **Codex + Claude Code** as the backend,
and connect to `ws://127.0.0.1:18789`. The office's **Coding Agents Floor**
shows two named agents; their chats invoke the corresponding CLI processes.
A coding task can edit files **in the configured workspace**.

To make the backend the default, set these environment variables for **Studio**
(not just the adapter):

```bash
CLAW3D_GATEWAY_URL=ws://127.0.0.1:18789
CLAW3D_GATEWAY_ADAPTER_TYPE=cli
```

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `CLAW3D_CLI_WORKSPACE` | *required* | Existing absolute project directory where commands execute. |
| `CLAW3D_CLI_ADAPTER_PORT` | `18789` | WebSocket port; listens on `127.0.0.1` only. |
| `CLAW3D_CLI_TOKEN` | empty | Optional gateway token; use the same token in Studio. |
| `CLAW3D_CODEX_BIN` | `codex` | Absolute CLI executable path or command in PATH. |
| `CLAW3D_CLAUDE_BIN` | `claude` | Absolute CLI executable path or command in PATH. |
| `CLAW3D_CLAUDE_PERMISSION_MODE` | `acceptEdits` | `plan`, `default` or `acceptEdits`. |

Codex runs with **workspace-write sandbox**. Claude Code runs in
`acceptEdits` mode by default; use `plan` for non-writing tasks. Neither
adapter uses a shell to interpolate prompts. **Never run coding agents on
untrusted task input or sensitive directories.** If exposing Studio beyond
localhost, set `STUDIO_ACCESS_TOKEN` and protect access to both endpoints.
The CLI adapter itself cannot be bound to a public network interface.

The adapter supports chat streaming, cancellation, two independent main
sessions, history, session resets, agent roster, and status. Agent creation,
OpenClaw approvals/config editing, scheduled jobs and skills management
are **not** implemented for this backend. Each CLI manages its own auth,
tool permissions, and native session files. Claw3D's chat history in this
adapter is **in-memory**, so restarting it clears the UI transcript.

## Troubleshooting

- **"CLI not installed"**: install the CLI for Linux/WSL and ensure it is on
  the adapter process's `PATH`, or set its `CLAW3D_*_BIN` variable.
- **Authentication failure**: run the corresponding CLI's login flow directly
  in your terminal, then retry.
- **Agent busy**: cancel its current task or wait for it to finish.
- **Port 18789 in use**: run with `CLAW3D_CLI_ADAPTER_PORT=18790` and use
  `ws://127.0.0.1:18790` in Studio.
- **No agent on the floor**: confirm that the selected backend is
  `Codex + Claude Code`, rather than `OpenClaw` or `Demo`.
