import type * as schema from "@agentclientprotocol/sdk";
import type { Client } from "@agentclientprotocol/sdk";
import type { PermissionHandler } from "./permission-handler.js";

export interface TurnState {
  texts: string[];
  toolCalls: string[];
  stopReason: string;
  resolve: () => void;
}

export class AcpClient implements Client {
  private turns = new Map<string, TurnState>();
  private sessionTitles = new Map<string, string>();

  constructor(private permissionHandler: PermissionHandler) {}

  startTurn(sessionId: string): {
    texts: string[];
    toolCalls: string[];
    done: Promise<string>;
  } {
    let resolveTurn: (reason: string) => void;
    const done = new Promise<string>((resolve) => {
      resolveTurn = resolve;
    });
    const state: TurnState = {
      texts: [],
      toolCalls: [],
      stopReason: "end_turn",
      resolve: () => resolveTurn(state.stopReason),
    };
    this.turns.set(sessionId, state);
    return { texts: state.texts, toolCalls: state.toolCalls, done };
  }

  completeTurn(sessionId: string, stopReason: string) {
    const state = this.turns.get(sessionId);
    if (state) {
      state.stopReason = stopReason;
      state.resolve();
    }
  }

  clearTurn(sessionId: string) {
    this.turns.delete(sessionId);
  }

  getSessionTitle(sessionId: string): string | undefined {
    return this.sessionTitles.get(sessionId);
  }

  // ── Client interface ──────────────────────────────────

  async requestPermission(
    params: schema.RequestPermissionRequest
  ): Promise<schema.RequestPermissionResponse> {
    const result = await this.permissionHandler.handle(
      params.toolCall,
      params.options,
      params.sessionId
    );
    if (result.outcome === "cancelled") {
      return { outcome: { outcome: "cancelled" as const } };
    }
    return {
      outcome: {
        outcome: "selected" as const,
        optionId: result.optionId ?? undefined,
      } as any,
    };
  }

  async sessionUpdate(params: schema.SessionNotification): Promise<void> {
    const { sessionId, update } = params;
    const state = this.turns.get(sessionId);
    if (!state) return;

    const su: any = update;

    // Text is nested in content.text for message/thought chunks
    const contentText = su.content?.text;
    if (typeof contentText === "string") {
      state.texts.push(contentText);
    }

    // Direct text field (legacy or simpler chunks)
    if (typeof su.text === "string") {
      state.texts.push(su.text);
    }

    // Track tool calls
    if (su.sessionUpdate === "tool_call") {
      state.toolCalls.push(`${su.title ?? "?"} [${su.kind ?? "other"}]`);
    }

    // Track session title
    if (su.sessionUpdate === "session_info_update") {
      if (su.title) this.sessionTitles.set(sessionId, su.title);
    }
  }
}
