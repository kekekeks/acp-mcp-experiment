import * as cp from "node:child_process";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";

import {
  ClientSideConnection,
  ndJsonStream,
} from "@agentclientprotocol/sdk";
import type * as schema from "@agentclientprotocol/sdk";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { AcpClient } from "./acp-client.js";
import { SessionStore } from "./session-store.js";
import { OutputManager } from "./output-manager.js";
import { createAutoApproveHandler, type PermissionHandler } from "./permission-handler.js";
import { Logger } from "./logger.js";

// ── Helpers ──────────────────────────────────────────────

function parseModelSpec(spec: string): [string, string | null] {
  const colon = spec.indexOf(":");
  if (colon === -1) return [spec, null];
  return [spec.slice(0, colon), spec.slice(colon + 1)];
}

// ── Bridge ────────────────────────────────────────────────

export class Bridge {
  private conn: ClientSideConnection | null = null;
  private acpClient: AcpClient;
  private store: SessionStore;
  private output: OutputManager;
  private log: Logger;
  private agentInfo = { name: "unknown", version: "?" };
  private agentCapabilities: Record<string, boolean> = {};
  private availableModels: any[] = [];
  private aliasMap: Map<string, string> = new Map();
  private hasModelFlags: boolean;
  private activeSessions = new Set<string>();
  private turnCounters = new Map<string, number>();

  constructor(
    private cwd: string,
    sessionsFile: string | undefined,
    models: [string, string | null][],
    private requirePermissions: boolean,
    private acpCommand: string,
    private acpArgs: string[],
    private permissionHandler: PermissionHandler
  ) {
    this.acpClient = new AcpClient(permissionHandler);
    this.store = new SessionStore(cwd, sessionsFile);
    this.output = new OutputManager(this.store.getOutputDir());
    this.log = new Logger(this.store.getOutputDir(), "bridge");
    this.hasModelFlags = models.length > 0;

    this.log.info(`Starting bridge cwd=${cwd} acp=${acpCommand} models=${JSON.stringify(models)}`);

    for (const [aliasOrId, modelId] of models) {
      this.aliasMap.set(aliasOrId, modelId ?? aliasOrId);
    }
  }

  // ── ACP Connection ──────────────────────────────────────

  private async ensureConnected(): Promise<ClientSideConnection> {
    if (this.conn) return this.conn;

    const cmd = [this.acpCommand, ...this.acpArgs];
    this.log.info(`[bridge] Spawning: ${cmd.join(" ")}`);

    const proc = cp.spawn(this.acpCommand, this.acpArgs, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });

    // Convert Node.js streams to Web Streams for ndJsonStream
    const readable = Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>;
    const writable = Writable.toWeb(proc.stdin!) as WritableStream<Uint8Array>;
    const stream = ndJsonStream(writable, readable);

    this.conn = new ClientSideConnection(
      () => this.acpClient,
      stream
    );

    // Log stderr
    proc.stderr?.on("data", (d: Buffer) => {
      process.stderr.write(`[agent stderr] ${d.toString()}`);
    });

    proc.on("exit", (code) => {
      this.log.warn(`[bridge] ACP agent exited with code ${code}`);
      this.conn = null;
    });

    this.log.info("[bridge] ACP connection established");

    // Initialize
    const init = await this.conn.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "acp-mcp-bridge", title: "ACP-to-MCP Bridge", version: "0.1.0" },
    });

    this.agentInfo = {
      name: init.agentInfo?.name ?? "unknown",
      version: init.agentInfo?.version ?? "?",
    };
    const caps: any = init.agentCapabilities ?? {};
    this.agentCapabilities = {
      loadSession: !!(caps as any).loadSession,
      close: !!(caps as any).sessionCapabilities?.close,
      delete: !!(caps as any).sessionCapabilities?.delete,
      fork: !!(caps as any).sessionCapabilities?.fork,
      list: !!(caps as any).sessionCapabilities?.list,
      resume: !!(caps as any).sessionCapabilities?.resume,
    };

    this.log.info(
      `[bridge] Agent: ${this.agentInfo.name} v${this.agentInfo.version} caps=${JSON.stringify(this.agentCapabilities)}`
    );

    // Discover models
    await this.discoverModels();
    return this.conn;
  }

  private async discoverModels() {
    try {
      const conn = await this.ensureConnected();
      const resp = await conn.newSession({ cwd: this.cwd, mcpServers: [] });
      const configOptions = (resp as any).configOptions as any[] | undefined;
      if (configOptions) {
        for (const opt of configOptions) {
          if (opt?.category === "model" && opt?.type === "select") {
            for (const val of opt.options ?? []) {
              if (val.value) {
                this.availableModels.push(val);
              }
            }
          }
        }
      }
      this.log.info(`[bridge] Discovered ${this.availableModels.length} models`);
      // Best-effort close — opencode doesn't support session/close
      await conn.cancel({ sessionId: resp.sessionId }).catch(() => {});
    } catch (e) {
      this.log.warn(`[bridge] Model discovery failed:`, e);
    }
  }

  // ── Model resolution ────────────────────────────────────

  private resolveModel(model?: string): string | null {
    if (!model) return null;
    if (this.hasModelFlags) {
      const resolved = this.aliasMap.get(model.toLowerCase());
      if (!resolved) return null; // not in allowlist
      return resolved;
    }
    return model; // no filtering
  }

  private getModelsList(): Array<{ id: string; name: string; description: string }> {
    if (!this.hasModelFlags) {
      return this.availableModels.map(m => ({
        id: m.value,
        name: m.name ?? m.value,
        description: m.description ?? "",
      }));
    }
    const result: Array<{ id: string; name: string; description: string }> = [];
    const seen = new Set<string>();
    for (const [alias, modelId] of this.aliasMap) {
      if (seen.has(alias)) continue;
      seen.add(alias);
      const agentModel = this.availableModels.find(m => m.value === modelId);
      result.push({
        id: alias,
        name: agentModel?.name ?? modelId,
        description: agentModel?.description ?? "",
      });
    }
    return result;
  }

  // ── MCP Tool handlers ───────────────────────────────────

  private async handleAgentPrompt(args: any): Promise<CallToolResult> {
    const conn = await this.ensureConnected();
    const prompt = args.prompt as string;
    const model = this.resolveModel(args.model);
    const cwd = (args.cwd as string) ?? this.cwd;

    const start = Date.now();

    const resp = await conn.newSession({ cwd, mcpServers: [] });
    const sid = resp.sessionId;

    if (model) {
      try {
        await conn.setSessionConfigOption({ sessionId: sid, configId: "model", value: model });
        this.log.info(`Model set to ${model} for session ${sid}`);
      } catch (e: any) {
        this.log.warn(`Model config failed for ${model}: ${e?.message ?? e}`);
        await conn.cancel({ sessionId: sid }).catch(() => {});
        this.store.remove(sid);
        this.activeSessions.delete(sid);
        return { isError: true, content: [{ type: "text", text: `Model '${args.model ?? model}' not available. Use agent_list_models for valid aliases.` }] };
      }
    }

    const { texts, toolCalls, done } = this.acpClient.startTurn(sid);
    const promptResp = await conn.prompt({
      sessionId: sid,
      prompt: [{ type: "text", text: prompt }],
    });
    const stopReason = (promptResp.stopReason as any)?.toString?.() ?? String(promptResp.stopReason ?? "end_turn");
    this.acpClient.completeTurn(sid, stopReason);
    await done;

    const text = texts.join("");
    this.acpClient.clearTurn(sid);

    const elapsed = (Date.now() - start) / 1000;
    const outputPath = this.output.writeOneShot(prompt, model ?? "default", text, stopReason, elapsed);

    await conn.closeSession({ sessionId: sid }).catch(() => {});

    const summary = text.length > 200 ? text.slice(0, 200) + "..." : text;
    return {
      content: [{
        type: "text",
        text: `Summary (${stopReason}): ${summary}\n\nFull output: ${outputPath}\nLength: ${text.length} chars, ${elapsed.toFixed(1)}s`,
      }],
    };
  }

  private async handleAgentSessionNew(args: any): Promise<CallToolResult> {
    const conn = await this.ensureConnected();
    const prompt = args.prompt as string;
    const model = this.resolveModel(args.model);
    const cwd = (args.cwd as string) ?? this.cwd;

    const start = Date.now();
    const resp = await conn.newSession({ cwd, mcpServers: [] });
    const sid = resp.sessionId;
    this.activeSessions.add(sid);
    this.turnCounters.set(sid, 0);

    if (model) {
      try {
        await conn.setSessionConfigOption({ sessionId: sid, configId: "model", value: model });
        this.log.info(`Model set to ${model} for session ${sid}`);
      } catch (e: any) {
        this.log.warn(`Model config failed for ${model}: ${e?.message ?? e}`);
        await conn.cancel({ sessionId: sid }).catch(() => {});
        this.store.remove(sid);
        this.activeSessions.delete(sid);
        return { isError: true, content: [{ type: "text", text: `Model '${args.model ?? model}' not available. Use agent_list_models for valid aliases.` }] };
      }
    }

    const { texts, toolCalls, done } = this.acpClient.startTurn(sid);
    const promptResp = await conn.prompt({
      sessionId: sid,
      prompt: [{ type: "text", text: prompt }],
    });
    const stopReason = (promptResp.stopReason as any)?.toString?.() ?? String(promptResp.stopReason ?? "end_turn");
    this.acpClient.completeTurn(sid, stopReason);
    await done;

    const text = texts.join("");
    this.acpClient.clearTurn(sid);

    const elapsed = (Date.now() - start) / 1000;
    const turn = 1;
    this.turnCounters.set(sid, turn);
    const outputPath = this.output.writeSessionTurn(sid, turn, prompt, model ?? "default", text, stopReason, elapsed);

    const title = this.acpClient.getSessionTitle(sid);
    this.store.add(sid, this.agentInfo.name, model);
    if (title) this.store.update(sid, { title });

    const summary = text.length > 200 ? text.slice(0, 200) + "..." : text;
    return {
      content: [{
        type: "text",
        text: `Session: ${sid}\nTitle: ${title ?? "(auto-generated on next prompt)"}\nSummary (${stopReason}): ${summary}\n\nFull output: ${outputPath}\nLength: ${text.length} chars, ${elapsed.toFixed(1)}s`,
      }],
    };
  }

  private async handleAgentSessionPrompt(args: any): Promise<CallToolResult> {
    const conn = await this.ensureConnected();
    const sid = args.sessionId as string;
    const prompt = args.prompt as string;

    if (!this.store.exists(sid)) {
      return { isError: true, content: [{ type: "text", text: `Error: session '${sid}' not found in current workspace` }] };
    }

    if (!this.activeSessions.has(sid)) {
      this.log.info(`[bridge] Re-activating session ${sid}`);
      try {
        if (this.agentCapabilities.resume) {
          await conn.resumeSession({ cwd: this.cwd, sessionId: sid, mcpServers: [] });
        } else {
          await conn.loadSession({ cwd: this.cwd, sessionId: sid, mcpServers: [] });
        }
        const stored = this.store.get(sid);
        if (stored && !this.turnCounters.has(sid)) {
          this.turnCounters.set(sid, stored.turnCount ?? 0);
        }
      } catch (e) {
        this.log.warn(`[bridge] Session reactivation failed:`, e);
      }
      this.activeSessions.add(sid);
    }

    const start = Date.now();
    const { texts, toolCalls, done } = this.acpClient.startTurn(sid);
    const promptResp = await conn.prompt({
      sessionId: sid,
      prompt: [{ type: "text", text: prompt }],
    });
    const stopReason = (promptResp.stopReason as any)?.toString?.() ?? String(promptResp.stopReason ?? "end_turn");
    this.acpClient.completeTurn(sid, stopReason);
    await done;

    const text = texts.join("");
    this.acpClient.clearTurn(sid);

    const elapsed = (Date.now() - start) / 1000;
    const turn = (this.turnCounters.get(sid) ?? 0) + 1;
    this.turnCounters.set(sid, turn);
    const curModel = this.store.get(sid)?.model ?? "default";
    const outputPath = this.output.writeSessionTurn(sid, turn, prompt, curModel, text, stopReason, elapsed);
    const title = this.acpClient.getSessionTitle(sid);
    this.store.update(sid, { title: title ?? null, turnCount: turn });

    const summary = text.length > 200 ? text.slice(0, 200) + "..." : text;
    return {
      content: [{
        type: "text",
        text: `Turn ${turn} in session ${sid}\nSummary (${stopReason}): ${summary}\n\nFull output: ${outputPath}\nLength: ${text.length} chars, ${elapsed.toFixed(1)}s`,
      }],
    };
  }

  private async handleAgentSessionCancel(args: any): Promise<CallToolResult> {
    const conn = await this.ensureConnected();
    await conn.cancel({ sessionId: args.sessionId });
    return { content: [{ type: "text", text: "Cancelled" }] };
  }

  private async handleAgentSessionClose(args: any): Promise<CallToolResult> {
    const conn = await this.ensureConnected();
    const sid = args.sessionId as string;
    if (!this.store.exists(sid)) {
      return { isError: true, content: [{ type: "text", text: `Error: session '${sid}' not found` }] };
    }
    if (this.agentCapabilities.close) {
      await conn.closeSession({ sessionId: sid }).catch(() => {});
    }
    this.store.remove(sid);
    this.activeSessions.delete(sid);
    this.turnCounters.delete(sid);
    return { content: [{ type: "text", text: `Session ${sid} closed` }] };
  }

  private async handleAgentSessionDelete(args: any): Promise<CallToolResult> {
    const conn = await this.ensureConnected();
    const sid = args.sessionId as string;
    if (!this.store.exists(sid)) {
      return { isError: true, content: [{ type: "text", text: `Error: session '${sid}' not found` }] };
    }
    await conn.extMethod("session/delete", { sessionId: sid }).catch(() => {});
    this.store.remove(sid);
    this.output.deleteSessionOutputs(sid);
    this.activeSessions.delete(sid);
    this.turnCounters.delete(sid);
    return { content: [{ type: "text", text: `Session ${sid} deleted` }] };
  }

  private async handleAgentSessionList(_args: any): Promise<CallToolResult> {
    const sessions = this.store.list();
    if (sessions.length === 0) {
      return { content: [{ type: "text", text: "No sessions in current workspace" }] };
    }
    const lines = sessions.map(s =>
      `  ${s.sessionId.slice(0, 32)}... — ${s.title ?? "(no title)"} (model: ${s.model ?? "default"})`
    );
    return { content: [{ type: "text", text: "Sessions:\n" + lines.join("\n") }] };
  }

  private async handleAgentSessionLoad(args: any): Promise<CallToolResult> {
    const conn = await this.ensureConnected();
    const sid = args.sessionId as string;
    if (!this.store.exists(sid)) {
      return { isError: true, content: [{ type: "text", text: `Error: session '${sid}' not found` }] };
    }
    const meta = this.store.get(sid);
    await conn.loadSession({ cwd: this.cwd, sessionId: sid, mcpServers: [] });
    this.activeSessions.add(sid);
    if (!this.turnCounters.has(sid)) {
      this.turnCounters.set(sid, meta?.turnCount ?? 0);
    }
    return { content: [{ type: "text", text: `Session ${sid} loaded. Title: ${meta?.title ?? "(no title)"}` }] };
  }

  private async handleAgentSessionFork(args: any): Promise<CallToolResult> {
    const conn = await this.ensureConnected();
    const sid = args.sessionId as string;
    if (!this.store.exists(sid)) {
      return { isError: true, content: [{ type: "text", text: `Error: session '${sid}' not found` }] };
    }
    const resp = await conn.unstable_forkSession({ cwd: this.cwd, sessionId: sid, mcpServers: [] });
    const newSid = resp.sessionId;
    this.activeSessions.add(newSid);
    this.turnCounters.set(newSid, 0);
    const meta = this.store.get(sid);
    this.store.add(newSid, this.agentInfo.name, meta?.model);
    return { content: [{ type: "text", text: `Session forked: ${newSid} (from ${sid})` }] };
  }

  private async handleAgentListModels(_args: any): Promise<CallToolResult> {
    await this.ensureConnected();
    const models = this.getModelsList();
    if (models.length === 0) {
      return { content: [{ type: "text", text: "No models available" }] };
    }
    const lines = models.map(m => `  ${m.id} — ${m.name}`);
    return { content: [{ type: "text", text: "Available models:\n" + lines.join("\n") }] };
  }

  // ── Run ──────────────────────────────────────────────────

  async run() {
    const conn = await this.ensureConnected();

    const mcp = new McpServer({
      name: "acp-mcp-bridge",
      version: "0.1.0",
    });

    const hasFork = this.agentCapabilities.fork ?? false;
    const hasDelete = this.agentCapabilities.delete ?? false;

    // agent_prompt
    mcp.tool(
      "agent_prompt",
      "Send a one-off prompt to a subagent. Full session lifecycle per call — no state persisted.",
      {
        prompt: z.string().describe("The user message to send to the subagent"),
        model: z.string().optional().describe("Model alias or ID to use"),
        cwd: z.string().optional().describe("Working directory. Defaults to bridge server cwd."),
      },
      (args) => this.handleAgentPrompt(args)
    );

    // agent_session_new
    mcp.tool(
      "agent_session_new",
      "Create a persistent session and send an initial prompt. Returns sessionId for future agent_session_prompt calls.",
      {
        prompt: z.string().describe("Initial user message"),
        model: z.string().optional().describe("Model alias or ID"),
        cwd: z.string().optional().describe("Working directory. Defaults to bridge cwd."),
      },
      (args) => this.handleAgentSessionNew(args)
    );

    // agent_session_prompt
    mcp.tool(
      "agent_session_prompt",
      "Continue a conversation in an existing session.",
      {
        sessionId: z.string().describe("Session ID from agent_session_new"),
        prompt: z.string().describe("User message"),
      },
      (args) => this.handleAgentSessionPrompt(args)
    );

    // agent_session_cancel
    mcp.tool(
      "agent_session_cancel",
      "Cancel an ongoing prompt in a session.",
      { sessionId: z.string().describe("Session to cancel") },
      (args) => this.handleAgentSessionCancel(args)
    );

    // agent_session_close
    mcp.tool(
      "agent_session_close",
      "Close a session (removes from tracking, preserves output files).",
      { sessionId: z.string().describe("Session to close") },
      (args) => this.handleAgentSessionClose(args)
    );

    // agent_session_list
    mcp.tool(
      "agent_session_list",
      "List sessions known in the current workspace.",
      { cwd: z.string().optional().describe("Filter by working directory. Defaults to current workspace.") },
      (args) => this.handleAgentSessionList(args)
    );

    // agent_session_load
    mcp.tool(
      "agent_session_load",
      "Resume a previous session, ready for agent_session_prompt.",
      { sessionId: z.string().describe("Session to resume") },
      (args) => this.handleAgentSessionLoad(args)
    );

    // agent_list_models
    mcp.tool(
      "agent_list_models",
      "List available models with aliases.",
      {},
      (args) => this.handleAgentListModels(args)
    );

    if (hasFork) {
      mcp.tool(
        "agent_session_fork",
        "Create an independent copy of an existing session.",
        { sessionId: z.string().describe("Source session to fork") },
        (args) => this.handleAgentSessionFork(args)
      );
    }

    if (hasDelete) {
      mcp.tool(
        "agent_session_delete",
        "Permanently delete a session and all its output files.",
        { sessionId: z.string().describe("Session to delete") },
        (args) => this.handleAgentSessionDelete(args)
      );
    }

    const transport = new StdioServerTransport();
    await mcp.connect(transport);
    this.log.info("[bridge] MCP server ready");
  }
}

// ── CLI ────────────────────────────────────────────────────

export function main() {
  const args = process.argv.slice(2);
  const cwd = process.env.BRIDGE_CWD ?? process.cwd();
  let sessionsFile: string | undefined;
  const models: [string, string | null][] = [];
  let requirePermissions = false;
  let acpCommand = "opencode";
  let acpArgs: string[] = ["acp"];

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--cwd":
        process.env.BRIDGE_CWD = args[++i]!;
        break;
      case "--sessions-file":
        sessionsFile = args[++i];
        break;
      case "--model":
        models.push(parseModelSpec(args[++i]!));
        break;
      case "--require-permissions":
        requirePermissions = true;
        break;
      case "--acp-command":
        acpCommand = args[++i]!;
        break;
      case "--acp-args":
        while (args[i + 1] && !args[i + 1]!.startsWith("--")) {
          acpArgs.push(args[++i]!);
        }
        break;
      default:
        break;
    }
  }

  const bridge = new Bridge(
    cwd,
    sessionsFile,
    models,
    requirePermissions,
    acpCommand,
    acpArgs,
    createAutoApproveHandler()
  );

  bridge.run().catch((e) => {
    console.error("[bridge] Fatal error:", e);
    process.exit(1);
  });
}
