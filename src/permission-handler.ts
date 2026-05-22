export interface PermissionHandler {
  handle(
    toolCall: any,
    options: any[],
    sessionId: string
  ): Promise<{ outcome: "selected" | "cancelled"; optionId?: string }>;
}

export function createAutoApproveHandler(): PermissionHandler {
  return {
    async handle(_toolCall, options, _sessionId) {
      const allowOption = options.find((o: any) => o.kind?.includes("allow"));
      return {
        outcome: "selected",
        optionId: allowOption?.optionId ?? options[0]?.optionId ?? "allow-once",
      };
    },
  };
}
