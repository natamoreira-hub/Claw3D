"use strict";

/**
 * Local, loopback-only gateway adapter exposing Codex and Claude Code as real
 * Claw3D agents. OpenClaw is not required for this optional integration.
 */
const http = require("node:http");
const { randomUUID, timingSafeEqual } = require("node:crypto");
const { WebSocketServer } = require("ws");
const { AGENTS, resolveWorkspace, startCliRun } = require("./cli-agent-runner");

const MAIN_KEY = "main";
const DEFAULT_PORT = 18789;
const MAX_MESSAGE_BYTES = 256 * 1024;
const HISTORY_LIMIT = 80;
const agents = Object.values(AGENTS);
const historyBySession = new Map();
const modelSettings = new Map();
const cliSessions = new Map();
const activeRuns = new Map();
const subscribers = new Set();
let eventSeq = 0;

const generateId = () => randomUUID().replace(/-/g, "");
const sessionKeyFor = (agentId) => `agent:${agentId}:${MAIN_KEY}`;
const resOk = (id, payload = {}) => ({ type: "res", id, ok: true, payload });
const resErr = (id, code, message) => ({ type: "res", id, ok: false, error: { code, message } });

function historyFor(key) {
  if (!historyBySession.has(key)) historyBySession.set(key, []);
  return historyBySession.get(key);
}

function appendHistory(key, role, content) {
  const entries = historyFor(key);
  entries.push({ role, content, timestamp: Date.now() });
  if (entries.length > HISTORY_LIMIT) entries.splice(0, entries.length - HISTORY_LIMIT);
}

function notify(event, payload) {
  const frame = { type: "event", event, seq: eventSeq++, payload };
  for (const send of subscribers) {
    try { send(frame); } catch {}
  }
}

function sessionFor(key) {
  if (typeof key !== "string") return null;
  const match = /^agent:(codex|claude):main$/.exec(key);
  return match ? { agentId: match[1], key } : null;
}

function presenceSnapshot() {
  const recent = agents.map((agent) => {
    const key = sessionKeyFor(agent.id);
    const entry = historyFor(key).at(-1);
    const active = [...activeRuns.values()].some((run) => run.sessionKey === key);
    return entry || active ? { key, updatedAt: entry?.timestamp || Date.now() } : null;
  }).filter(Boolean);
  return {
    sessions: {
      recent,
      byAgent: agents.map((agent) => ({
        agentId: agent.id,
        recent: recent.filter((entry) => entry.key === sessionKeyFor(agent.id)),
      })),
    },
  };
}

function agentListPayload(workspace) {
  return agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    role: "Coding Agent",
    workspace,
    identity: { name: agent.name, emoji: agent.id === "codex" ? "💻" : "🛠️" },
  }));
}

function startChat(agentId, key, prompt, runId, workspace, runCli) {
  if (activeRuns.has(agentId)) {
    return { error: "This agent is already working. Wait for it or cancel the current task." };
  }
  if (activeRuns.size >= 2) {
    return { error: "The two coding agents are already busy." };
  }
  let cliSessionId = cliSessions.get(key) || null;
  let handle;
  try {
    handle = runCli({
      agentId,
      prompt,
      workspace,
      sessionId: cliSessionId,
      onText: (text) => notify("chat", {
        runId, sessionKey: key, state: "delta",
        message: { role: "assistant", content: text },
      }),
      onSessionId: (nextId) => {
        cliSessionId = nextId;
        cliSessions.set(key, nextId);
      },
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Could not start CLI." };
  }
  activeRuns.set(agentId, { sessionKey: key, runId, abort: handle.abort });
  appendHistory(key, "user", prompt);
  notify("presence", presenceSnapshot());
  handle.done.then((result) => {
    if (result.sessionId) cliSessions.set(key, result.sessionId);
    if (result.state === "aborted") {
      notify("chat", { runId, sessionKey: key, state: "aborted" });
      return;
    }
    appendHistory(key, "assistant", result.text);
    notify("chat", {
      runId, sessionKey: key, state: "final", stopReason: "end_turn",
      message: { role: "assistant", content: result.text },
    });
  }).catch((error) => {
    const message = error instanceof Error ? error.message : "CLI execution failed.";
    appendHistory(key, "assistant", "CLI error: " + message);
    notify("chat", { runId, sessionKey: key, state: "error", errorMessage: message });
  }).finally(() => {
    if (activeRuns.get(agentId)?.runId === runId) activeRuns.delete(agentId);
    notify("presence", presenceSnapshot());
  });
  return { status: "started", runId };
}

async function handleMethod(method, params, id, context) {
  const p = params && typeof params === "object" ? params : {};
  switch (method) {
    case "agents.list":
      return resOk(id, { defaultId: "codex", mainKey: MAIN_KEY, agents: agentListPayload(context.workspace) });
    case "agents.create":
    case "agents.delete":
    case "agents.update":
      return resErr(id, "unsupported_method", "CLI agents are fixed: Codex and Claude Code.");
    case "models.list":
      return resOk(id, { models: agents.map((agent) => ({ id: agent.model, name: agent.name, provider: agent.id })) });
    case "sessions.list":
      return resOk(id, {
        sessions: agents.map((agent) => {
          const key = sessionKeyFor(agent.id);
          return {
            key, agentId: agent.id, displayName: "Main",
            updatedAt: historyFor(key).at(-1)?.timestamp || null,
            origin: { label: agent.name, provider: agent.id },
            model: agent.model,
            modelProvider: agent.id,
          };
        }),
      });
    case "sessions.preview": {
      const keys = Array.isArray(p.keys) ? p.keys.filter((key) => sessionFor(key)) : [];
      const limit = Math.max(1, Math.min(24, Number(p.limit) || 8));
      const maxChars = Math.max(1, Math.min(1500, Number(p.maxChars) || 240));
      return resOk(id, {
        ts: Date.now(),
        previews: keys.map((key) => ({
          key, status: historyFor(key).length ? "ok" : "empty",
          items: historyFor(key).slice(-limit).map((entry) => ({
            role: entry.role,
            text: entry.content.slice(0, maxChars),
            timestamp: entry.timestamp,
          })),
        })),
      });
    }
    case "sessions.patch": {
      const key = p.key;
      const session = sessionFor(key);
      if (!session) return resErr(id, "invalid_session", "Unknown CLI agent session.");
      if (p.model && p.model !== AGENTS[session.agentId].model) {
        return resErr(id, "invalid_model", "This CLI agent has a fixed provider/model.");
      }
      const settings = modelSettings.get(key) || {};
      if (p.thinkingLevel !== undefined) settings.thinkingLevel = p.thinkingLevel;
      modelSettings.set(key, settings);
      return resOk(id, {
        ok: true, key,
        entry: { thinkingLevel: settings.thinkingLevel },
        resolved: { model: AGENTS[session.agentId].model, modelProvider: session.agentId },
      });
    }
    case "sessions.reset": {
      const session = sessionFor(p.key);
      if (!session) return resErr(id, "invalid_session", "Unknown CLI agent session.");
      if (activeRuns.has(session.agentId)) return resErr(id, "busy", "Cancel the current task first.");
      historyBySession.delete(session.key);
      cliSessions.delete(session.key);
      notify("presence", presenceSnapshot());
      return resOk(id, { ok: true });
    }
    case "chat.history": {
      const session = sessionFor(p.sessionKey);
      if (!session) return resErr(id, "invalid_session", "Unknown CLI agent session.");
      return resOk(id, { sessionKey: session.key, messages: historyFor(session.key) });
    }
    case "chat.send": {
      const session = sessionFor(p.sessionKey);
      if (!session) return resErr(id, "invalid_session", "Unknown CLI agent session.");
      const prompt = typeof p.message === "string" ? p.message.trim() : "";
      const runId = typeof p.idempotencyKey === "string" && p.idempotencyKey ? p.idempotencyKey : generateId();
      if (!prompt) return resOk(id, { status: "no-op", runId });
      if (prompt.length > 12_000) return resErr(id, "too_large", "Message is limited to 12,000 characters.");
      const running = activeRuns.get(session.agentId);
      if (running?.runId === runId) return resOk(id, { status: "started", runId });
      const result = startChat(session.agentId, session.key, prompt, runId, context.workspace, context.runCli);
      return result.error ? resErr(id, "cli_start_failed", result.error) : resOk(id, result);
    }
    case "chat.abort": {
      const matches = [...activeRuns.values()].filter((run) =>
        (typeof p.runId === "string" && p.runId)
          ? run.runId === p.runId
          : run.sessionKey === p.sessionKey
      );
      for (const run of matches) run.abort();
      return resOk(id, { ok: true, aborted: matches.length });
    }
    case "agent.wait": {
      const timeoutMs = Math.max(0, Math.min(30000, Number(p.timeoutMs) || 30000));
      const until = Date.now() + timeoutMs;
      while ([...activeRuns.values()].some((run) => run.runId === p.runId) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return resOk(id, {
        status: [...activeRuns.values()].some((run) => run.runId === p.runId) ? "running" : "done",
      });
    }
    case "status":
      return resOk(id, presenceSnapshot());
    case "wake":
      return resOk(id, { ok: true });
    case "agents.files.get":
      return resOk(id, { file: { missing: true } });
    case "agents.files.set":
      return resErr(id, "unsupported_method", "CLI agents manage their own project files.");
    case "config.get":
      return resOk(id, {
        config: { gateway: { reload: { mode: "hot" } } },
        hash: "cli-adapter", exists: false, path: "",
      });
    case "config.patch":
    case "config.set":
      return resErr(id, "unsupported_method", "Configure the local CLI adapter with environment variables.");
    case "exec.approvals.get":
      return resOk(id, {
        path: "", exists: false, hash: "cli-approvals",
        file: { version: 1, defaults: { security: "deny", ask: "on-miss" }, agents: {} },
      });
    case "exec.approvals.set":
    case "exec.approval.resolve":
      return resErr(id, "unsupported_method", "Approvals are managed by each CLI.");
    case "skills.status":
      return resOk(id, { skills: [] });
    case "cron.list":
      return resOk(id, { jobs: [] });
    default:
      return resErr(id, "unsupported_method", "This CLI adapter does not support " + method + ".");
  }
}

/** Browser upgrades must originate from a local Studio page, never a third-party website. */
function isAllowedLocalOrigin(origin) {
  if (!origin) return true; // Node clients and the Studio server proxy.
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function tokensMatch(actual, expected) {
  const provided = Buffer.from(actual || "");
  const wanted = Buffer.from(expected || "");
  return provided.length === wanted.length && timingSafeEqual(provided, wanted);
}

function startAdapter({
  env = process.env,
  runCli = startCliRun,
  port = Number(env.CLAW3D_CLI_ADAPTER_PORT || DEFAULT_PORT),
  host = "127.0.0.1",
} = {}) {
  const workspace = resolveWorkspace(env);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Invalid CLAW3D_CLI_ADAPTER_PORT.");
  }
  if (host !== "127.0.0.1") {
    throw new Error("The coding CLI adapter must bind to 127.0.0.1.");
  }
  const expectedToken = env.CLAW3D_CLI_TOKEN || "";
  const httpServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end("Claw3D coding CLI adapter: Codex + Claude Code\n");
  });
  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: MAX_MESSAGE_BYTES,
    verifyClient: ({ origin }) => isAllowedLocalOrigin(origin),
  });
  wss.on("connection", (ws) => {
    let connected = false;
    const send = (frame) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    };
    subscribers.add(send);
    send({ type: "event", event: "connect.challenge", payload: { nonce: generateId() } });
    ws.on("message", async (raw) => {
      let frame;
      try { frame = JSON.parse(raw.toString("utf8")); } catch { return; }
      if (!frame || frame.type !== "req" || typeof frame.id !== "string" || typeof frame.method !== "string") return;
      const { id, method, params } = frame;
      if (method === "connect") {
        const suppliedToken = typeof params?.auth?.token === "string" ? params.auth.token : "";
        if (expectedToken && !tokensMatch(suppliedToken, expectedToken)) {
          send(resErr(id, "unauthorized", "Invalid CLI adapter token."));
          ws.close(1008, "Unauthorized");
          return;
        }
        connected = true;
        send(resOk(id, {
          type: "hello-ok", protocol: 3, adapterType: "cli",
          features: {
            methods: [
              "agents.list", "models.list", "sessions.list", "sessions.preview",
              "sessions.patch", "sessions.reset", "chat.send", "chat.abort",
              "chat.history", "agent.wait", "status", "wake",
            ],
            events: ["chat", "presence"],
          },
          snapshot: {
            health: {
              agents: agents.map((agent) => ({
                agentId: agent.id, name: agent.name, isDefault: agent.id === "codex",
              })),
              defaultAgentId: "codex",
            },
            sessionDefaults: { mainKey: MAIN_KEY },
          },
          auth: { role: "operator", scopes: ["operator.admin"] },
          policy: { tickIntervalMs: 30_000 },
        }));
        return;
      }
      if (!connected) return send(resErr(id, "not_connected", "Connect first."));
      try {
        const result = await handleMethod(method, params, id, { workspace, runCli });
        send(result);
      } catch (error) {
        send(resErr(id, "internal_error", error instanceof Error ? error.message : "Unknown error."));
      }
    });
    const cleanup = () => subscribers.delete(send);
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  });

  httpServer.listen(port, host, () => {
    console.log("[cli-gateway] Listening on ws://" + host + ":" + httpServer.address().port);
    console.log("[cli-gateway] Workspace: " + workspace);
    console.log("[cli-gateway] CLI execution is enabled for local connections.");
  });
  return { httpServer, wss };
}

if (require.main === module) {
  try { startAdapter(); } catch (error) {
    console.error("[cli-gateway]", error.message);
    process.exitCode = 1;
  }
}

module.exports = { startAdapter, handleMethod, tokensMatch, sessionFor, isAllowedLocalOrigin };
