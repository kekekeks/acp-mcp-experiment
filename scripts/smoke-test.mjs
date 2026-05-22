#!/usr/bin/env node
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as cp from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BRIDGE = path.join(ROOT, "dist", "index.js");

const PASS = [];
const FAIL = [];

function ok(msg) { PASS.push(msg); console.log(`  ✅ ${msg}`); }
function nope(msg, detail) { FAIL.push(msg); console.log(`  ❌ ${msg}${detail ? ": " + detail : ""}`); }

function textOf(result) {
  const c = result?.content;
  if (!c || c.length === 0) return "";
  return c[0].text ?? "";
}

async function main() {
  console.log("=== ACP-to-MCP Bridge Smoke Test ===\n");

  // Start bridge
  console.log("--- Starting bridge ---");
  const transport = new StdioClientTransport({
    command: "node",
    args: [BRIDGE, "--model", "test:opencode/gpt-5-nano"],
    cwd: ROOT,
  });

  const client = new Client({ name: "smoke-test", version: "1" }, { capabilities: {} });
  await client.connect(transport);
  ok("MCP connection established");

  // 1. List tools
  console.log("\n--- 1. List tools ---");
  const { tools } = await client.listTools();
  for (const t of tools) console.log(`    - ${t.name}`);
  if (tools.length >= 8) ok("Expected tools present");
  else nope("Missing tools", `expected >=8, got ${tools.length}`);

  // 2. List models
  console.log("\n--- 2. List models ---");
  const m0 = await client.callTool({ name: "agent_list_models", arguments: {} });
  const mt = textOf(m0).split("\n")[0];
  console.log(`  ${mt}`);
  if (textOf(m0).includes("test")) ok("Model alias 'test' appears");
  else nope("Model alias missing");

  // 3. First one-off
  console.log("\n--- 3. One-off prompt (first) ---");
  const t0 = Date.now();
  const r1 = await client.callTool({
    name: "agent_prompt",
    arguments: { prompt: "Reply with exactly: OK-1", model: "test" },
  });
  const r1t = textOf(r1).split("\n")[0];
  console.log(`  ${r1t} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  if (textOf(r1).includes("end_turn")) ok("First one-off completed");
  else nope("First one-off failed");

  // 4. Second one-off (tests no freeze)
  console.log("\n--- 4. One-off prompt (second) ---");
  const t1 = Date.now();
  const r2 = await client.callTool({
    name: "agent_prompt",
    arguments: { prompt: "Reply with exactly: OK-2", model: "test" },
  });
  const r2t = textOf(r2).split("\n")[0];
  console.log(`  ${r2t} (${((Date.now() - t1) / 1000).toFixed(1)}s)`);
  if (textOf(r2).includes("end_turn")) ok("Second one-off completed (no freeze)");
  else nope("Second one-off failed/froze");

  // 5. Session create + continue
  console.log("\n--- 5. Session create + continue ---");
  const s1 = await client.callTool({
    name: "agent_session_new",
    arguments: { prompt: "Remember: the answer is 42", model: "test" },
  });
  const s1t = textOf(s1);
  const sid = s1t.match(/Session:\s*(\S+)/)?.[1];
  if (sid) ok(`Session created: ${sid.slice(0, 20)}...`);
  else { nope("No session ID"); return; }

  const s2 = await client.callTool({
    name: "agent_session_prompt",
    arguments: { sessionId: sid, prompt: "What was the answer?" },
  });
  if (textOf(s2).includes("end_turn")) ok("Session prompt completed");
  else nope("Session prompt failed");

  // 6. Session list
  console.log("\n--- 6. Session list ---");
  const sl = await client.callTool({ name: "agent_session_list", arguments: {} });
  if (textOf(sl).includes(sid.slice(0, 10))) ok("Session appears in list");
  else nope("Session missing from list");

  // 7. Session close
  console.log("\n--- 7. Session close ---");
  await client.callTool({ name: "agent_session_close", arguments: { sessionId: sid } });
  const sl2 = await client.callTool({ name: "agent_session_list", arguments: {} });
  if (!textOf(sl2).includes(sid.slice(0, 10))) ok("Session removed after close");
  else nope("Session still listed after close");

  // Summary
  console.log(`\n${"═".repeat(50)}`);
  console.log(` Results: ${PASS.length} passed, ${FAIL.length} failed`);
  console.log(`${"═".repeat(50)}`);

  await transport.close();
  process.exit(FAIL.length > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
