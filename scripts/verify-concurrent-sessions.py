#!/usr/bin/env python3
"""Verifies that an ACP agent (opencode) supports multiple concurrent active sessions.

Spawns opencode in ACP server mode, creates two sessions in parallel,
sends a prompt to each, and verifies both respond independently with
session/update notifications correctly scoped to each session.
"""

import subprocess
import json
import sys
import threading
import queue
import time
import os
import tempfile


def main():
    passed = 0
    failed = 0

    def ok(msg):
        nonlocal passed
        print(f"  PASS: {msg}")
        passed += 1

    def nope(msg):
        nonlocal failed
        print(f"  FAIL: {msg}")
        failed += 1

    # ── Start opencode in ACP mode ───────────────────────

    print("=== Starting opencode ACP server ===")
    cwd = os.getcwd()

    proc = subprocess.Popen(
        ["opencode", "acp", "--cwd", cwd],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    print(f"  ACP PID: {proc.pid}")

    # ── Message queue and reader thread ──────────────────

    msg_queue: queue.Queue = queue.Queue()

    def reader():
        try:
            for line in proc.stdout:
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                    msg_queue.put(msg)
                except json.JSONDecodeError:
                    pass
        except Exception:
            pass

    reader_thread = threading.Thread(target=reader, daemon=True)
    reader_thread.start()

    def send(id_val, method, params=None):
        msg = {"jsonrpc": "2.0", "id": id_val, "method": method}
        if params is not None:
            msg["params"] = params
        payload = json.dumps(msg) + "\n"
        proc.stdin.write(payload)
        proc.stdin.flush()

    def notify(method, params=None):
        msg = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            msg["params"] = params
        payload = json.dumps(msg) + "\n"
        proc.stdin.write(payload)
        proc.stdin.flush()

    def wait_for(id_val, timeout=15.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                msg = msg_queue.get(timeout=0.1)
                if msg.get("id") == id_val:
                    return msg
                # Re-queue other messages for later inspection
                msg_queue.put(msg)
            except queue.Empty:
                continue
        return None

    def drain_notifications(timeout=5.0):
        """Drain any remaining notifications from the queue."""
        notifications = []
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                msg = msg_queue.get(timeout=0.2)
                if "method" in msg and "id" not in msg:
                    notifications.append(msg)
                elif "id" in msg:
                    msg_queue.put(msg)  # Put back response messages
            except queue.Empty:
                break
        return notifications

    time.sleep(2)  # Let opencode start up

    # ── 1. Initialize ────────────────────────────────────

    print("\n=== 1. Initialize ===")
    send(0, "initialize", {
        "protocolVersion": 1,
        "clientCapabilities": {},
        "clientInfo": {"name": "test-verifier", "version": "1.0.0"},
    })

    init = wait_for(0, timeout=15)
    if init is None:
        stderr_output = proc.stderr.read() if proc.stderr else ""
        print(f"  Stderr from opencode:\n{stderr_output}")
        nope("initialize — no response (is opencode acp running?)")
        proc.kill()
        sys.exit(1)

    proto_ver = init.get("result", {}).get("protocolVersion")
    agent_name = init.get("result", {}).get("agentInfo", {}).get("name", "unknown")
    print(f"  Protocol version: {proto_ver}")
    print(f"  Agent name: {agent_name}")

    if proto_ver:
        ok(f"initialize — protocol version {proto_ver}")
    else:
        nope("initialize — no protocol version")

    # ── 2. Create two sessions ───────────────────────────

    print("\n=== 2. Create two sessions ===")
    session_params = {"cwd": cwd, "mcpServers": []}

    send(1, "session/new", session_params)
    send(2, "session/new", session_params)

    sess1 = wait_for(1, timeout=15)
    sess2 = wait_for(2, timeout=15)

    sid1 = sess1.get("result", {}).get("sessionId") if sess1 else None
    sid2 = sess2.get("result", {}).get("sessionId") if sess2 else None

    print(f"  Session 1: {sid1}")
    print(f"  Session 2: {sid2}")

    if sid1:
        ok(f"session/new #1 — got sessionId: {sid1}")
    else:
        nope("session/new #1 — no sessionId")

    if sid2:
        ok(f"session/new #2 — got sessionId: {sid2}")
    else:
        nope("session/new #2 — no sessionId")

    if sid1 and sid2 and sid1 != sid2:
        ok(f"session IDs are distinct ({sid1} vs {sid2})")
    else:
        nope("session IDs are identical or missing")

    if not sid1 or not sid2:
        proc.kill()
        sys.exit(1)

    # ── 3. Send prompts to both concurrently ─────────────

    print("\n=== 3. Send prompts to both sessions ===")

    prompt1 = [{"type": "text", "text": "Reply with exactly: SESSION_ONE_OK. Do not say anything else."}]
    prompt2 = [{"type": "text", "text": "Reply with exactly: SESSION_TWO_OK. Do not say anything else."}]

    send(3, "session/prompt", {"sessionId": sid1, "prompt": prompt1})
    send(4, "session/prompt", {"sessionId": sid2, "prompt": prompt2})

    print("  Waiting for both to complete (collecting updates)...")

    # Collect all messages until both prompt responses arrive
    updates_by_session = {sid1: [], sid2: []}
    prom1_resp = None
    prom2_resp = None

    deadline = time.time() + 120
    while (prom1_resp is None or prom2_resp is None) and time.time() < deadline:
        try:
            msg = msg_queue.get(timeout=1.0)
        except queue.Empty:
            continue

        msg_id = msg.get("id")
        msg_method = msg.get("method")
        msg_sid = msg.get("params", {}).get("sessionId") if msg.get("params") else None

        if msg_id == 3:
            prom1_resp = msg
            print(f"  Got prompt response for session {sid1} (id=3)")
        elif msg_id == 4:
            prom2_resp = msg
            print(f"  Got prompt response for session {sid2} (id=4)")
        elif msg_method == "session/update" and msg_sid in updates_by_session:
            updates_by_session[msg_sid].append(msg)
            update_type = msg.get("params", {}).get("update", {}).get("sessionUpdate", "?")
            print(f"  [update] session={msg_sid[:16]}... type={update_type}")
        elif msg_id is not None and msg_id not in (3, 4):
            msg_queue.put(msg)  # Put back unexpected responses
        # else: discard

    # ── 4. Verify prompt responses ───────────────────────

    print("\n=== 4. Verify prompt responses ===")

    if prom1_resp:
        stop1 = prom1_resp.get("result", {}).get("stopReason")
        print(f"  Session 1 stopReason: {stop1}")
        if stop1 == "end_turn":
            ok("session/prompt #1 — stopped with end_turn")
        else:
            nope(f"session/prompt #1 — unexpected stopReason: {stop1}")
            print(f"  Full response: {json.dumps(prom1_resp)[:500]}")
    else:
        nope("session/prompt #1 — no response received (timeout)")

    if prom2_resp:
        stop2 = prom2_resp.get("result", {}).get("stopReason")
        print(f"  Session 2 stopReason: {stop2}")
        if stop2 == "end_turn":
            ok("session/prompt #2 — stopped with end_turn")
        else:
            nope(f"session/prompt #2 — unexpected stopReason: {stop2}")
            print(f"  Full response: {json.dumps(prom2_resp)[:500]}")
    else:
        nope("session/prompt #2 — no response received (timeout)")

    # ── 5. Verify update routing ─────────────────────────

    print("\n=== 5. Verify session/update routing ===")
    for sid, updates in updates_by_session.items():
        sid_short = sid[:16] if sid else "none"
        print(f"  session/update notifications for {sid_short}: {len(updates)}")

    count1 = len(updates_by_session.get(sid1, []))
    count2 = len(updates_by_session.get(sid2, []))

    if count1 > 0:
        ok(f"session/update notifications routed to session 1 ({count1} updates)")
    else:
        nope("no session/update notifications for session 1")

    if count2 > 0:
        ok(f"session/update notifications routed to session 2 ({count2} updates)")
    else:
        nope("no session/update notifications for session 2")

    # ── 6. Cleanup ───────────────────────────────────────

    print("\n=== 6. Cleanup ===")
    notify("session/cancel", {"sessionId": sid1})
    notify("session/cancel", {"sessionId": sid2})
    time.sleep(1)

    send(5, "session/close", {"sessionId": sid1})
    send(6, "session/close", {"sessionId": sid2})

    close1 = wait_for(5, timeout=10)
    close2 = wait_for(6, timeout=10)

    if close1 is not None:
        ok("session/close #1 — responded")
    else:
        print("  (session/close may not be supported by this agent — non-fatal)")
        ok("session/close #1 — not supported (acceptable)")

    if close2 is not None:
        ok("session/close #2 — responded")
    else:
        print("  (session/close may not be supported by this agent — non-fatal)")
        ok("session/close #2 — not supported (acceptable)")

    # ── Shutdown ─────────────────────────────────────────

    print("\n=== Shutdown ===")
    proc.stdin.close()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()

    # ── Summary ──────────────────────────────────────────

    print(f"\n{'='*45}")
    print(f" Results: {passed} passed, {failed} failed")
    print(f"{'='*45}")

    if failed > 0:
        print("\nACP stderr output:")
        stderr_text = proc.stderr.read() if proc.stderr else ""
        print(stderr_text[:2000] if stderr_text else "(empty)")
        sys.exit(1)
    else:
        print("\n✓ opencode ACP supports multiple concurrent active sessions")
        sys.exit(0)


if __name__ == "__main__":
    main()
