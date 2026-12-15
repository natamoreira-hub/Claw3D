"use strict";

/**
 * Runs the installed Codex and Claude Code CLIs from a fixed local workspace.
 * No shell is involved; prompts are forwarded as data, never interpreted here.
 */
const { spawn } = require("node:child_process");
const { existsSync, statSync } = require("node:fs");
const path = require("node:path");

const AGENTS = Object.freeze({
  codex: {
    id: "codex",
    name: "Codex",
    model: "openai/codex-cli",
    executable: "codex",
  },
  claude: {
    id: "claude",
    name: "Claude Code",
    model: "anthropic/claude-code-cli",
    executable: "claude",
  },
});
const MAX_OUTPUT_CHARS = 160_000;
const MAX_STDERR_CHARS = 8_000;
const MAX_LINE_CHARS = 512_000;
const ALLOWED_CLAUDE_MODES = new Set(["default", "acceptEdits", "plan"]);

function resolveWorkspace(env = process.env) {
  const value = env.CLAW3D_CLI_WORKSPACE?.trim();
  if (!value) {
    throw new Error("Set CLAW3D_CLI_WORKSPACE to the project directory that Codex and Claude may access.");
  }
  const directory = path.resolve(value);
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw new Error("CLAW3D_CLI_WORKSPACE must point to an existing directory.");
  }
  return directory;
}

function commandFor(agentId, sessionId, workspace, env = process.env) {
  if (agentId === "codex") {
    const executable = env.CLAW3D_CODEX_BIN || "codex";
    const args = sessionId
      ? ["exec", "resume", "--json", "-c", "sandbox_mode=workspace-write", sessionId, "-"]
      : ["exec", "--json", "--sandbox", "workspace-write", "--cd", workspace, "--skip-git-repo-check", "-"];
    return { executable, args, stdinPrompt: true };
  }
  if (agentId === "claude") {
    const executable = env.CLAW3D_CLAUDE_BIN || "claude";
    const mode = env.CLAW3D_CLAUDE_PERMISSION_MODE || "acceptEdits";
    if (!ALLOWED_CLAUDE_MODES.has(mode)) {
      throw new Error("Invalid CLAW3D_CLAUDE_PERMISSION_MODE; use default, acceptEdits or plan.");
    }
    const args = ["--print", "--verbose", "--output-format", "stream-json", "--permission-mode", mode];
    if (sessionId) args.push("--resume", sessionId);
    return { executable, args, stdinPrompt: true };
  }
  throw new Error("Unknown coding CLI agent.");
}

function textFromClaudeContent(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

/** Parse only the real assistant output, not intermediate tool arguments. */
function parseCliEvent(agentId, event) {
  if (!event || typeof event !== "object") return {};
  if (agentId === "codex") {
    if (event.type === "thread.started" && typeof event.thread_id === "string") {
      return { sessionId: event.thread_id };
    }
    if (event.type === "item.completed" && event.item?.type === "agent_message") {
      return { text: String(event.item.text || "") };
    }
    if (event.type === "error" && event.message) return { error: String(event.message) };
    if (event.type === "turn.failed") return { error: event.error?.message || "Codex run failed." };
    return {};
  }
  if (event.type === "system" && typeof event.session_id === "string") {
    return { sessionId: event.session_id };
  }
  if (event.type === "assistant" && event.message) {
    return { text: textFromClaudeContent(event.message.content) };
  }
  if (event.type === "result") {
    return {
      ...(typeof event.result === "string" ? { text: event.result } : {}),
      ...(event.is_error ? { error: String(event.result || "Claude Code run failed.") } : {}),
      ...(typeof event.session_id === "string" ? { sessionId: event.session_id } : {}),
    };
  }
  return {};
}

function startCliRun({
  agentId,
  prompt,
  workspace,
  sessionId,
  onText = () => {},
  onSessionId = () => {},
  env = process.env,
  spawnProcess = spawn,
}) {
  if (!AGENTS[agentId]) throw new Error("Unknown coding CLI agent.");
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 12_000) {
    throw new Error("Task must be 1–12,000 characters.");
  }
  const directory = path.resolve(workspace);
  const { executable, args } = commandFor(agentId, sessionId, directory, env);
  const child = spawnProcess(executable, args, {
    cwd: directory,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    env,
    windowsHide: true,
  });

  let output = "";
  let stderr = "";
  let parseBuffer = "";
  let errorMessage = "";
  let cancelled = false;
  let resolvedSessionId = sessionId || null;

  const appendText = (value) => {
    if (!value || value === output) return;
    // Some tools emit successive messages while others repeat a cumulative transcript.
    output = value.startsWith(output) ? value : (output ? output + "\n\n" + value : value);
    output = output.slice(-MAX_OUTPUT_CHARS);
    onText(output);
  };
  const consume = (raw) => {
    if (!raw.trim() || raw.length > MAX_LINE_CHARS) return;
    let event;
    try { event = JSON.parse(raw); } catch { return; }
    const parsed = parseCliEvent(agentId, event);
    if (parsed.sessionId) {
      resolvedSessionId = parsed.sessionId;
      onSessionId(resolvedSessionId);
    }
    if (parsed.text) appendText(parsed.text);
    if (parsed.error) errorMessage = parsed.error;
  };

  child.stdout.on("data", (chunk) => {
    parseBuffer += chunk.toString("utf8");
    if (parseBuffer.length > MAX_LINE_CHARS) {
      parseBuffer = "";
      errorMessage = "CLI output line exceeded the supported size.";
    }
    let index;
    while ((index = parseBuffer.indexOf("\n")) !== -1) {
      consume(parseBuffer.slice(0, index));
      parseBuffer = parseBuffer.slice(index + 1);
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS);
  });
  child.stdin.on("error", () => {});
  child.stdin.end(prompt);

  const done = new Promise((resolve, reject) => {
    child.once("error", (error) => {
      const hint = error.code === "ENOENT"
        ? agentId + " CLI is not installed in the adapter's PATH."
        : error.message;
      reject(new Error(hint));
    });
    child.once("close", (code, signal) => {
      if (parseBuffer.trim()) consume(parseBuffer);
      if (cancelled) {
        resolve({ state: "aborted", text: output, sessionId: resolvedSessionId });
      } else if (code !== 0 || errorMessage) {
        reject(new Error(errorMessage || stderr || agentId + " exited " + (signal || code)));
      } else {
        resolve({ state: "final", text: output || "(No text response.)", sessionId: resolvedSessionId });
      }
    });
  });

  return {
    done,
    abort() {
      if (cancelled) return;
      cancelled = true;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      timer.unref();
    },
  };
}

module.exports = { AGENTS, resolveWorkspace, commandFor, parseCliEvent, startCliRun };
