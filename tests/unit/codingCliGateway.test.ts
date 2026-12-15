// @vitest-environment node

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const runner = require("../../server/cli-agent-runner.js");
const adapter = require("../../server/cli-gateway-adapter.js");

describe("coding CLI runner", () => {
  it("uses a writable sandbox without unsafe bypass flags", () => {
    const command = runner.commandFor("codex", null, "/tmp/work", {});
    expect(command.args).toContain("workspace-write");
    expect(command.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(command.args).toContain("--cd");
  });

  it("restricts Claude's permission mode and supports session resume", () => {
    const command = runner.commandFor("claude", "123", "/tmp/work", {});
    expect(command.args).toContain("--resume");
    expect(command.args).toContain("acceptEdits");
    expect(() =>
      runner.commandFor("claude", null, "/tmp/work", {
        CLAW3D_CLAUDE_PERMISSION_MODE: "bypassPermissions",
      })
    ).toThrow();
  });

  it("extracts Codex and Claude Code session IDs and actual replies", () => {
    expect(runner.parseCliEvent("codex", { type: "thread.started", thread_id: "abc" }))
      .toEqual({ sessionId: "abc" });
    expect(runner.parseCliEvent("codex", {
      type: "item.completed", item: { type: "agent_message", text: "Code reviewed." },
    })).toEqual({ text: "Code reviewed." });
    expect(runner.parseCliEvent("claude", {
      type: "assistant", message: { content: [{ type: "text", text: "Hello" }] },
    })).toEqual({ text: "Hello" });
    expect(runner.parseCliEvent("claude", {
      type: "result", session_id: "xyz", result: "Done.", is_error: false,
    })).toEqual({ text: "Done.", sessionId: "xyz" });
    expect(runner.parseCliEvent("codex", {
      type: "item.completed", item: { type: "command_execution", command: "rm -rf /" },
    })).toEqual({});
  });
});

describe("coding CLI gateway", () => {
  let server: ReturnType<typeof adapter.startAdapter>;
  let client: WebSocket;
  let workspace = "";
  let port = 0;
  let counter = 0;
  const events: unknown[] = [];

  const request = (method: string, params: unknown = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = String(++counter);
      const timer = setTimeout(() => reject(new Error("Timeout waiting for " + method)), 2000);
      const handler = (raw: Buffer) => {
        const frame = JSON.parse(raw.toString("utf8"));
        if (frame.type !== "res" || frame.id !== id) return;
        client.off("message", handler);
        clearTimeout(timer);
        resolve(frame);
      };
      client.on("message", handler);
      client.send(JSON.stringify({ type: "req", id, method, params }));
    });

  beforeAll(async () => {
    workspace = mkdtempSync(join(tmpdir(), "claw3d-cli-test-"));
    server = adapter.startAdapter({
      port: 0,
      env: { CLAW3D_CLI_WORKSPACE: workspace, CLAW3D_CLI_TOKEN: "secret" },
      runCli: ({ agentId, onText, onSessionId }: {
        agentId: string;
        onText: (text: string) => void;
        onSessionId: (id: string) => void;
      }) => {
        const done = new Promise((resolve) => setTimeout(() => {
          onSessionId("session-" + agentId);
          onText("Real " + agentId + " output");
          resolve({ state: "final", text: "Real " + agentId + " output", sessionId: "session-" + agentId });
        }, 20));
        return { done, abort: () => {} };
      },
    });
    await new Promise<void>((resolve) => {
      if (server.httpServer.listening) resolve();
      else server.httpServer.once("listening", resolve);
    });
    port = (server.httpServer.address() as { port: number }).port;
    client = new WebSocket("ws://127.0.0.1:" + port);
    client.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (parsed.type === "event") events.push(parsed);
    });
    await new Promise<void>((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
  });

  afterAll(async () => {
    client?.close();
    await new Promise<void>((resolve) => server.wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.httpServer.close(() => resolve()));
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("rejects the wrong token and authenticates the correct one", async () => {
    const denied = await request("connect", { auth: { token: "wrong" } });
    expect(denied.ok).toBe(false);
    await new Promise<void>((resolve) => client.once("close", () => resolve()));

    client = new WebSocket("ws://127.0.0.1:" + port);
    client.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (parsed.type === "event") events.push(parsed);
    });
    await new Promise<void>((resolve) => client.once("open", resolve));
    const accepted = await request("connect", { auth: { token: "secret" } });
    expect(accepted.ok).toBe(true);
    expect((accepted.payload as Record<string, unknown>).adapterType).toBe("cli");
  });

  it("publishes both coding agents and real task output", async () => {
    const roster = await request("agents.list");
    expect(roster.ok).toBe(true);
    const agents = (roster.payload as { agents: { id: string }[] }).agents;
    expect(agents.map((a) => a.id)).toEqual(["codex", "claude"]);

    const response = await request("chat.send", {
      sessionKey: "agent:codex:main",
      message: "Inspect the project",
      idempotencyKey: "test-run",
    });
    expect(response.ok).toBe(true);
    await new Promise<void>((resolve, reject) => {
      const until = setTimeout(() => reject(new Error("CLI never completed")), 2000);
      const poll = setInterval(() => {
        if (events.some((event) => {
          const frame = event as { event: string; payload?: { runId?: string; state?: string } };
          return frame.event === "chat" && frame.payload?.runId === "test-run" && frame.payload?.state === "final";
        })) {
          clearInterval(poll);
          clearTimeout(until);
          resolve();
        }
      }, 10);
    });
    const history = await request("chat.history", { sessionKey: "agent:codex:main" });
    expect((history.payload as { messages: { content: string }[] }).messages.at(-1)?.content)
      .toBe("Real codex output");
  });

  it("accepts only local browser origins", () => {
    expect(adapter.isAllowedLocalOrigin("http://localhost:3000")).toBe(true);
    expect(adapter.isAllowedLocalOrigin("http://127.0.0.1:18789")).toBe(true);
    expect(adapter.isAllowedLocalOrigin("https://evil.example")).toBe(false);
    expect(adapter.isAllowedLocalOrigin("null")).toBe(false);
  });

  it("refuses unknown agent sessions", async () => {
    const result = await request("chat.send", {
      sessionKey: "agent:malicious:main",
      message: "Run a command",
    });
    expect(result.ok).toBe(false);
  });
});
