#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$DIR/milo-blood"

exec python3 - "$BIN" <<'PY'
import json
import os
import pty
import select
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BIN = sys.argv[1]
PASS = 0
FAIL = 0
REQUESTS = []
LOCK = threading.Lock()
SCENARIO = {"mode": "openai_ok"}

def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
    else:
        FAIL += 1
        print(f"FAIL: {name}: {detail}", file=sys.stderr)

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *args):
        pass
    def do_POST(self):
        length = int(self.headers.get("content-length", "0"))
        raw = self.rfile.read(length).decode("utf-8")
        with LOCK:
            REQUESTS.append({
                "path": self.path,
                "auth": self.headers.get("authorization"),
                "x_api_key": self.headers.get("x-api-key"),
                "anthropic_version": self.headers.get("anthropic-version"),
                "body": json.loads(raw),
            })
            mode = SCENARIO["mode"]

        if mode == "redirect":
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:1/never")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        if mode == "http_error":
            payload = json.dumps({"error": {"message": "bad test key"}}).encode("utf-8")
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

        def send_chunk(b):
            self.wfile.write(b)
            self.wfile.flush()

        if mode == "openai_ok":
            # Split multi-byte UTF-8 ("café 🚀") across chunks.
            full = 'data: {"choices":[{"delta":{"content":"Olá café 🚀"}}]}\n\n'.encode("utf-8")
            idx = full.index("é".encode("utf-8")) + 1
            send_chunk(full[:idx])
            time.sleep(0.01)
            send_chunk(full[idx:])
            send_chunk(b'data: {"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\n')
            send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
            send_chunk(b'data: [DONE]\n\n')
        elif mode == "openai_truncated":
            send_chunk(b'data: {"choices":[{"delta":{"content":"cut"}}]}\n\n')
        elif mode == "anthropic_ok":
            send_chunk(b'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":8}}}\n\n')
            send_chunk(b'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi from "}}\n\n')
            send_chunk(b'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Claude"}}\n\n')
            send_chunk(b'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n')
            send_chunk(b'event: message_stop\ndata: {"type":"message_stop"}\n\n')
        elif mode == "responses_ok":
            send_chunk(b'data: {"type":"response.output_text.delta","delta":"Resp "}\n\n')
            send_chunk(b'data: {"type":"response.output_text.delta","delta":"OK"}\n\n')
            send_chunk(b'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":5,"output_tokens":2}}}\n\n')
        elif mode == "slow_stream":
            send_chunk(b'data: {"choices":[{"delta":{"content":"waiting"}}]}\n\n')
            try:
                for _ in range(50):
                    time.sleep(0.1)
                    send_chunk(b': keepalive\n\n')
            except BrokenPipeError:
                pass
        elif mode == "tui_turn":
            body = json.loads(raw)
            count = len(body.get("messages", []))
            reply = f"turn-{count}"
            send_chunk(f'data: {{"choices":[{{"delta":{{"content":"{reply}"}}}}]}}\n\n'.encode("utf-8"))
            send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
            send_chunk(b'data: [DONE]\n\n')
        elif mode == "openai_tools":
            body = json.loads(raw)
            msgs = body.get("messages", [])
            has_tool_results = any(m.get("role") == "tool" for m in msgs)
            if not has_tool_results:
                send_chunk(b'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_ld","function":{"name":"list_dir","arguments":"{"}},{"index":1,"id":"call_rf","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}\n\n')
                send_chunk(b'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}},{"index":1,"function":{"arguments":"th\\":\\"note.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n')
                send_chunk(b'data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n')
                send_chunk(b'data: [DONE]\n\n')
            else:
                send_chunk(b'data: {"choices":[{"delta":{"content":"OpenAI tools done"}}]}\n\n')
                send_chunk(b'data: {"usage":{"prompt_tokens":20,"completion_tokens":4}}\n\n')
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
        elif mode == "openai_security":
            body = json.loads(raw)
            msgs = body.get("messages", [])
            has_tool_results = any(m.get("role") == "tool" for m in msgs)
            if not has_tool_results:
                send_chunk(b'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"sec_1","function":{"name":"read_file","arguments":"{\\"path\\":\\"../secret.txt\\"}"}},{"index":1,"id":"sec_2","function":{"name":"read_file","arguments":"{\\"path\\":\\"link.txt\\"}"}},{"index":2,"id":"sec_3","function":{"name":"read_file","arguments":"{\\"path\\":\\"my.fifo\\"}"}},{"index":3,"id":"sec_4","function":{"name":"shell","arguments":"{\\"command\\":\\"id\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
            else:
                send_chunk(b'data: {"choices":[{"delta":{"content":"blocked"}}]}\n\n')
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
        elif mode == "openai_repeat":
            send_chunk(b'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"rep_1","function":{"name":"read_file","arguments":"{\\"path\\":\\"note.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n')
            send_chunk(b'data: [DONE]\n\n')
        elif mode == "anthropic_tools":
            body = json.loads(raw)
            msgs = body.get("messages", [])
            has_result = any(
                isinstance(m.get("content"), list) and any(b.get("type") == "tool_result" for b in m["content"])
                for m in msgs
            )
            if not has_result:
                send_chunk(b'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":6}}}\n\n')
                send_chunk(b'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"anth_1","name":"read_file"}}\n\n')
                send_chunk(b'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\n')
                send_chunk(b'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"note.txt\\"}"}}\n\n')
                send_chunk(b'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n')
                send_chunk(b'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":3}}\n\n')
                send_chunk(b'event: message_stop\ndata: {"type":"message_stop"}\n\n')
            else:
                send_chunk(b'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\n\n')
                send_chunk(b'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Anthropic tools done"}}\n\n')
                send_chunk(b'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n')
                send_chunk(b'event: message_stop\ndata: {"type":"message_stop"}\n\n')
        elif mode == "openai_ext_tools":
            body = json.loads(raw)
            msgs = body.get("messages", [])
            has_tool_results = any(m.get("role") == "tool" for m in msgs)
            if not has_tool_results:
                calls = [
                    {"index": 0, "id": "ext_w", "function": {"name": "write_file", "arguments": json.dumps({"path": "created.txt", "content": "alpha line\nbeta line\n"})}},
                    {"index": 1, "id": "ext_g", "function": {"name": "glob", "arguments": json.dumps({"pattern": "*.txt"})}},
                ]
                send_chunk(f'data: {json.dumps({"choices": [{"delta": {"tool_calls": calls}, "finish_reason": "tool_calls"}]})}\n\n'.encode("utf-8"))
                send_chunk(b'data: [DONE]\n\n')
            elif sum(1 for m in msgs if m.get("role") == "tool") == 2:
                calls = [
                    {"index": 0, "id": "ext_e", "function": {"name": "edit_file", "arguments": json.dumps({"path": "created.txt", "old_string": "beta", "new_string": "GAMMA"})}},
                    {"index": 1, "id": "ext_gr", "function": {"name": "grep", "arguments": json.dumps({"pattern": "alpha"})}},
                    {"index": 2, "id": "ext_sh", "function": {"name": "shell_command", "arguments": json.dumps({"command": "echo shell-ok"})}},
                ]
                send_chunk(f'data: {json.dumps({"choices": [{"delta": {"tool_calls": calls}, "finish_reason": "tool_calls"}]})}\n\n'.encode("utf-8"))
                send_chunk(b'data: [DONE]\n\n')
            else:
                send_chunk(b'data: {"choices":[{"delta":{"content":"ext tools done"}}]}\n\n')
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
        elif mode == "openai_perm_test":
            body = json.loads(raw)
            msgs = body.get("messages", [])
            has_tool_results = any(m.get("role") == "tool" for m in msgs)
            if not has_tool_results:
                calls = [
                    {"index": 0, "id": "p_w", "function": {"name": "write_file", "arguments": json.dumps({"path": "perm.txt", "content": "written"})}},
                    {"index": 1, "id": "p_s", "function": {"name": "shell_command", "arguments": json.dumps({"command": "echo ran-shell"})}},
                ]
                send_chunk(f'data: {json.dumps({"choices": [{"delta": {"tool_calls": calls}, "finish_reason": "tool_calls"}]})}\n\n'.encode("utf-8"))
                send_chunk(b'data: [DONE]\n\n')
            else:
                send_chunk(b'data: {"choices":[{"delta":{"content":"perm done"}}]}\n\n')
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
        elif mode == "openai_memory_remember":
            body = json.loads(raw)
            msgs = body.get("messages", [])
            has_tool_results = any(m.get("role") == "tool" for m in msgs)
            if not has_tool_results:
                calls = [
                    {"index": 0, "id": "mem_r", "function": {"name": "remember", "arguments": json.dumps({"text": "User prefers dark espresso roast", "category": "preference", "tags": ["coffee", "espresso"]})}},
                ]
                send_chunk(f'data: {json.dumps({"choices": [{"delta": {"tool_calls": calls}, "finish_reason": "tool_calls"}]})}\n\n'.encode("utf-8"))
                send_chunk(b'data: [DONE]\n\n')
            else:
                send_chunk(b'data: {"choices":[{"delta":{"content":"remembered"}}]}\n\n')
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
        elif mode == "openai_memory_recall":
            body = json.loads(raw)
            msgs = body.get("messages", [])
            has_tool_results = any(m.get("role") == "tool" for m in msgs)
            if not has_tool_results:
                calls = [
                    {"index": 0, "id": "mem_q", "function": {"name": "recall", "arguments": json.dumps({"query": "coffee espresso"})}},
                ]
                send_chunk(f'data: {json.dumps({"choices": [{"delta": {"tool_calls": calls}, "finish_reason": "tool_calls"}]})}\n\n'.encode("utf-8"))
                send_chunk(b'data: [DONE]\n\n')
            else:
                send_chunk(b'data: {"choices":[{"delta":{"content":"recalled"}}]}\n\n')
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
        elif mode == "openai_mcp_test":
            body = json.loads(raw)
            msgs = body.get("messages", [])
            has_tool_results = any(m.get("role") == "tool" for m in msgs)
            if not has_tool_results:
                calls = [
                    {"index": 0, "id": "mcp_ro", "function": {"name": "mcp__mock__ping", "arguments": json.dumps({"msg": "hello"})}},
                    {"index": 1, "id": "mcp_rw", "function": {"name": "mcp__mock__mutate", "arguments": json.dumps({"value": "changed"})}},
                ]
                send_chunk(f'data: {json.dumps({"choices": [{"delta": {"tool_calls": calls}, "finish_reason": "tool_calls"}]})}\n\n'.encode("utf-8"))
                send_chunk(b'data: [DONE]\n\n')
            else:
                send_chunk(b'data: {"choices":[{"delta":{"content":"mcp done"}}]}\n\n')
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
        elif mode == "responses_tools":
            body = json.loads(raw)
            items = body.get("input", [])
            has_out = any(it.get("type") == "function_call_output" for it in items)
            if not has_out:
                send_chunk(b'data: {"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"resp_1","name":"read_file","arguments":""}}\n\n')
                send_chunk(b'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"path\\":"}\n\n')
                send_chunk(b'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"\\"note.txt\\"}"}\n\n')
                send_chunk(b'data: {"type":"response.output_item.done","item":{"id":"fc_1","type":"function_call","call_id":"resp_1","name":"read_file"}}\n\n')
                send_chunk(b'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":8,"output_tokens":3}}}\n\n')
            else:
                send_chunk(b'data: {"type":"response.output_text.delta","delta":"Responses tools done"}\n\n')
                send_chunk(b'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":15,"output_tokens":4}}}\n\n')

srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
port = srv.server_address[1]
base_url = f"http://127.0.0.1:{port}/v1"
t = threading.Thread(target=srv.serve_forever, daemon=True)
t.start()

def run_cli(env_extra, args):
    env = os.environ.copy()
    for k in ("MILO_NATIVE", "MILO_HOME", "MILO_NATIVE_PROVIDER", "MILO_NATIVE_BASE_URL", "MILO_NATIVE_MODEL", "MILO_NATIVE_API_KEY", "MILO_NATIVE_TOOLS", "MILO_NATIVE_ROOT", "MILO_BACKEND"):
        env.pop(k, None)
    env.update(env_extra)
    return subprocess.run([BIN, *args], env=env, capture_output=True, text=True, timeout=10)

try:
    # 1. OpenAI plain + split UTF-8 + auth header via stdin
    REQUESTS.clear()
    SCENARIO["mode"] = "openai_ok"
    p = run_cli({
        "MILO_NATIVE_PROVIDER": "openai",
        "MILO_NATIVE_BASE_URL": base_url,
        "MILO_NATIVE_MODEL": "test-model",
        "MILO_NATIVE_API_KEY": "sk-test-secret",
    }, ["run", "hello"])
    check("openai plain rc", p.returncode == 0, p.stderr)
    check("openai plain stdout", p.stdout == "Olá café 🚀\n", repr(p.stdout))
    check("openai path", REQUESTS[-1]["path"] == "/v1/chat/completions", REQUESTS[-1]["path"])
    check("openai auth", REQUESTS[-1]["auth"] == "Bearer sk-test-secret", REQUESTS[-1]["auth"])

    # 2. OpenAI --json mode
    p = run_cli({
        "MILO_NATIVE_PROVIDER": "openai",
        "MILO_NATIVE_BASE_URL": base_url,
        "MILO_NATIVE_MODEL": "test-model",
    }, ["run", "--json", "hello"])
    check("openai json rc", p.returncode == 0, p.stderr)
    events = [json.loads(line) for line in p.stdout.strip().splitlines()]
    types = [e["type"] for e in events]
    check("openai json events", types == ["text-delta", "usage", "done"], types)

    # 3. Anthropic streaming
    REQUESTS.clear()
    SCENARIO["mode"] = "anthropic_ok"
    p = run_cli({
        "MILO_NATIVE_PROVIDER": "anthropic",
        "MILO_NATIVE_BASE_URL": base_url,
        "MILO_NATIVE_MODEL": "claude-test",
        "MILO_NATIVE_API_KEY": "ak-test",
    }, ["run", "hello"])
    check("anthropic rc", p.returncode == 0, p.stderr)
    check("anthropic stdout", p.stdout == "Hi from Claude\n", repr(p.stdout))
    check("anthropic path", REQUESTS[-1]["path"] == "/v1/messages", REQUESTS[-1]["path"])
    check("anthropic key header", REQUESTS[-1]["x_api_key"] == "ak-test", REQUESTS[-1]["x_api_key"])
    check("anthropic version header", REQUESTS[-1]["anthropic_version"] == "2023-06-01", REQUESTS[-1]["anthropic_version"])

    # 4. Responses streaming
    REQUESTS.clear()
    SCENARIO["mode"] = "responses_ok"
    p = run_cli({
        "MILO_NATIVE_PROVIDER": "responses",
        "MILO_NATIVE_BASE_URL": base_url,
        "MILO_NATIVE_MODEL": "gpt-resp",
    }, ["run", "hello"])
    check("responses rc", p.returncode == 0, p.stderr)
    check("responses stdout", p.stdout == "Resp OK\n", repr(p.stdout))
    check("responses path", REQUESTS[-1]["path"] == "/v1/responses", REQUESTS[-1]["path"])

    # 5. Truncated stream fails explicitly
    SCENARIO["mode"] = "openai_truncated"
    p = run_cli({
        "MILO_NATIVE_PROVIDER": "openai",
        "MILO_NATIVE_BASE_URL": base_url,
        "MILO_NATIVE_MODEL": "test-model",
    }, ["run", "hello"])
    check("truncated rc", p.returncode == 1, p.returncode)
    check("truncated stderr", "ended before the message was complete" in p.stderr, p.stderr)

    # 6. HTTP error surfaces JSON message without silent fallback
    SCENARIO["mode"] = "http_error"
    p = run_cli({
        "MILO_NATIVE_PROVIDER": "openai",
        "MILO_NATIVE_BASE_URL": base_url,
        "MILO_NATIVE_MODEL": "test-model",
    }, ["run", "hello"])
    check("http_error rc", p.returncode == 1, p.returncode)
    check("http_error stderr", "bad test key" in p.stderr, p.stderr)

    # 7. Redirect refused
    SCENARIO["mode"] = "redirect"
    p = run_cli({
        "MILO_NATIVE_PROVIDER": "openai",
        "MILO_NATIVE_BASE_URL": base_url,
        "MILO_NATIVE_MODEL": "test-model",
    }, ["run", "hello"])
    check("redirect rc", p.returncode == 1, p.returncode)
    check("redirect stderr", "302" in p.stderr, p.stderr)

    # 8. Non-loopback plain HTTP refused before any request
    p = run_cli({
        "MILO_NATIVE_PROVIDER": "openai",
        "MILO_NATIVE_BASE_URL": "http://example.com/v1",
        "MILO_NATIVE_MODEL": "test-model",
    }, ["run", "hello"])
    check("non-loopback rc", p.returncode == 1, p.returncode)
    check("non-loopback stderr", "loopback" in p.stderr, p.stderr)

    # 9. Invalid provider rejected with valid options
    p = run_cli({
        "MILO_NATIVE_PROVIDER": "unknown",
        "MILO_NATIVE_BASE_URL": base_url,
        "MILO_NATIVE_MODEL": "test-model",
    }, ["run", "hello"])
    check("invalid provider rc", p.returncode == 1, p.returncode)
    check("invalid provider stderr", "openai, anthropic, responses" in p.stderr, p.stderr)

    # 10. Tool calling end-to-end (OpenAI, Anthropic, Responses, security, repetition guard)
    tmp_parent = tempfile.mkdtemp(prefix="milo-blood-native-")
    try:
        root_dir = os.path.join(tmp_parent, "root")
        os.makedirs(root_dir)
        with open(os.path.join(root_dir, "note.txt"), "w", encoding="utf-8") as f:
            f.write("hello from scoped file\n")
        with open(os.path.join(tmp_parent, "secret.txt"), "w", encoding="utf-8") as f:
            f.write("TOP SECRET\n")
        os.symlink(os.path.join(tmp_parent, "secret.txt"), os.path.join(root_dir, "link.txt"))
        os.mkfifo(os.path.join(root_dir, "my.fifo"))

        # 10a. No tools field when MILO_NATIVE_TOOLS is unset
        REQUESTS.clear()
        SCENARIO["mode"] = "openai_ok"
        p = run_cli({
            "MILO_NATIVE_PROVIDER": "openai",
            "MILO_NATIVE_BASE_URL": base_url,
            "MILO_NATIVE_MODEL": "test-model",
        }, ["run", "hello"])
        check("no tools field when disabled", "tools" not in REQUESTS[-1]["body"], REQUESTS[-1]["body"])

        # 10b. Missing MILO_NATIVE_ROOT rejected
        p = run_cli({
            "MILO_NATIVE_PROVIDER": "openai",
            "MILO_NATIVE_BASE_URL": base_url,
            "MILO_NATIVE_MODEL": "test-model",
            "MILO_NATIVE_TOOLS": "read_file",
        }, ["run", "hello"])
        check("missing root rc", p.returncode == 1, p.returncode)
        check("missing root stderr", "MILO_NATIVE_ROOT" in p.stderr, p.stderr)

        # 10c. OpenAI fragmented multi-call loop (--json)
        REQUESTS.clear()
        SCENARIO["mode"] = "openai_tools"
        p = run_cli({
            "MILO_NATIVE_PROVIDER": "openai",
            "MILO_NATIVE_BASE_URL": base_url,
            "MILO_NATIVE_MODEL": "test-model",
            "MILO_NATIVE_TOOLS": "read_file,list_dir",
            "MILO_NATIVE_ROOT": root_dir,
        }, ["run", "--json", "inspect"])
        check("openai tools rc", p.returncode == 0, p.stderr)
        events = [json.loads(line) for line in p.stdout.strip().splitlines()]
        types = [e["type"] for e in events]
        check("openai tools event sequence", types == ["usage", "tool-start", "tool-end", "tool-start", "tool-end", "text-delta", "usage", "done"], types)
        check("openai tools call ids replayed", len(REQUESTS) == 2 and any(m.get("tool_call_id") == "call_rf" and "hello from scoped file" in m.get("content", "") for m in REQUESTS[1]["body"]["messages"]), REQUESTS[1]["body"]["messages"] if len(REQUESTS) > 1 else [])

        # 10d. Security: path escape, symlink, FIFO, and unknown tool blocked
        REQUESTS.clear()
        SCENARIO["mode"] = "openai_security"
        p = run_cli({
            "MILO_NATIVE_PROVIDER": "openai",
            "MILO_NATIVE_BASE_URL": base_url,
            "MILO_NATIVE_MODEL": "test-model",
            "MILO_NATIVE_TOOLS": "read_file,list_dir",
            "MILO_NATIVE_ROOT": root_dir,
        }, ["run", "--json", "try bad"])
        check("security rc", p.returncode == 0, p.stderr)
        events = [json.loads(line) for line in p.stdout.strip().splitlines()]
        tool_ends = [e for e in events if e["type"] == "tool-end"]
        check("security 4 tool-ends", len(tool_ends) == 4, tool_ends)
        check("security all errors", all(e["isError"] is True for e in tool_ends), tool_ends)

        # 10e. Anthropic tool_use / tool_result loop
        REQUESTS.clear()
        SCENARIO["mode"] = "anthropic_tools"
        p = run_cli({
            "MILO_NATIVE_PROVIDER": "anthropic",
            "MILO_NATIVE_BASE_URL": base_url,
            "MILO_NATIVE_MODEL": "claude-test",
            "MILO_NATIVE_TOOLS": "read_file",
            "MILO_NATIVE_ROOT": root_dir,
        }, ["run", "--json", "read note"])
        check("anthropic tools rc", p.returncode == 0, p.stderr)
        events = [json.loads(line) for line in p.stdout.strip().splitlines()]
        check("anthropic tools done", any(e["type"] == "text-delta" and "Anthropic tools done" in e["delta"] for e in events), events)
        check("anthropic tools matched id", len(REQUESTS) == 2 and any(isinstance(m.get("content"), list) and any(b.get("tool_use_id") == "anth_1" for b in m["content"]) for m in REQUESTS[1]["body"]["messages"]), REQUESTS)

        # 10f. Responses function_call / function_call_output loop
        REQUESTS.clear()
        SCENARIO["mode"] = "responses_tools"
        p = run_cli({
            "MILO_NATIVE_PROVIDER": "responses",
            "MILO_NATIVE_BASE_URL": base_url,
            "MILO_NATIVE_MODEL": "gpt-resp",
            "MILO_NATIVE_TOOLS": "read_file",
            "MILO_NATIVE_ROOT": root_dir,
        }, ["run", "--json", "read note"])
        check("responses tools rc", p.returncode == 0, p.stderr)
        events = [json.loads(line) for line in p.stdout.strip().splitlines()]
        check("responses tools done", any(e["type"] == "text-delta" and "Responses tools done" in e["delta"] for e in events), events)
        check("responses tools matched id", len(REQUESTS) == 2 and any(it.get("type") == "function_call_output" and it.get("call_id") == "resp_1" and "hello from scoped file" in it.get("output", "") for it in REQUESTS[1]["body"]["input"]), REQUESTS)

        # 10g. Repeated action protection pauses cleanly
        REQUESTS.clear()
        SCENARIO["mode"] = "openai_repeat"
        p = run_cli({
            "MILO_NATIVE_PROVIDER": "openai",
            "MILO_NATIVE_BASE_URL": base_url,
            "MILO_NATIVE_MODEL": "test-model",
            "MILO_NATIVE_TOOLS": "read_file",
            "MILO_NATIVE_ROOT": root_dir,
        }, ["run", "--json", "loop"])
        check("repeat guard rc", p.returncode == 0, p.stderr)
        events = [json.loads(line) for line in p.stdout.strip().splitlines()]
        check("repeat guard paused", events[-1]["type"] == "done" and events[-1]["finishReason"] == "paused" and events[-1]["pauseReason"] == "stalled", events[-1])
        check("repeat guard stopped at 6", len(REQUESTS) == 6, len(REQUESTS))
    finally:
        shutil.rmtree(tmp_parent, ignore_errors=True)

    # 11. TUI multi-turn history, /clear reset, and Ctrl+C cancellation
    REQUESTS.clear()
    SCENARIO["mode"] = "tui_turn"
    master, slave = pty.openpty()
    env = os.environ.copy()
    env.update({
        "MILO_NATIVE_PROVIDER": "openai",
        "MILO_NATIVE_BASE_URL": base_url,
        "MILO_NATIVE_MODEL": "tui-model",
        "MILO_NATIVE_API_KEY": "sk-tui-secret",
    })
    proc = subprocess.Popen([BIN], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
    os.close(slave)

    def read_until(needle, timeout=4.0):
        buf = b""
        deadline = time.time() + timeout
        while time.time() < deadline:
            r, _, _ = select.select([master], [], [], 0.05)
            if r:
                try:
                    data = os.read(master, 4096)
                except OSError:
                    break
                if not data:
                    break
                buf += data
                if needle.encode("utf-8") in buf:
                    return buf.decode("utf-8", errors="replace")
        return buf.decode("utf-8", errors="replace")

    out = read_until("MILO")
    check("tui launched", "MILO" in out, repr(out[:200]))

    os.write(master, b"first\r")
    out1 = read_until("turn-1")
    check("tui turn 1", "turn-1" in out1, repr(out1[-200:]))
    _ = read_until("Type a message…")

    os.write(master, b"second\r")
    out2 = read_until("turn-3")
    check("tui turn 2 sends history", "turn-3" in out2, repr(out2[-200:]))
    _ = read_until("Type a message…")

    os.write(master, b"/clear\r")
    out_clear = read_until("Started a new Session.")
    check("tui clear", "Started a new Session." in out_clear, repr(out_clear[-200:]))

    os.write(master, b"after\r")
    out3 = read_until("turn-1")
    check("tui history reset after clear", "turn-1" in out3, repr(out3[-200:]))
    _ = read_until("Type a message…")

    SCENARIO["mode"] = "slow_stream"
    os.write(master, b"slow\r")
    out_slow = read_until("waiting")
    check("tui slow started", "waiting" in out_slow, repr(out_slow[-200:]))
    os.write(master, b"\x03")
    out_cancel = read_until("Turn interrupted.")
    check("tui ctrl-c cancelled", "Turn interrupted." in out_cancel, repr(out_cancel[-200:]))

    os.write(master, b"/exit\r")
    rc = proc.wait(timeout=4)
    os.close(master)
    check("tui exit clean", rc == 0, rc)
    # 12. Roadmap #6, #7, #8: MILO_NATIVE=1 config.yml + system prompt, Sessions, extended tools, permissions
    cfg_root = tempfile.mkdtemp(prefix="milo-blood-cfg-")
    try:
        milo_home = os.path.join(cfg_root, "milo-home")
        work_dir = os.path.join(cfg_root, "work")
        os.makedirs(milo_home)
        os.makedirs(work_dir)
        with open(os.path.join(milo_home, "config.yml"), "w", encoding="utf-8") as f:
            f.write(
                f"provider: local\n"
                f"model: cfg-model\n"
                f"providers:\n"
                f"  local:\n"
                f"    baseURL: {base_url}\n"
                f"    wire: openai\n"
                f"    keyless: true\n"
            )
        with open(os.path.join(work_dir, "AGENTS.md"), "w", encoding="utf-8") as f:
            f.write("Always mention BANANA_RULE.\n")

        # 12a. MILO_NATIVE=1 loads config.yml, sends system prompt with AGENTS.md, emits session event, saves on disk
        REQUESTS.clear()
        SCENARIO["mode"] = "tui_turn"
        p = run_cli({"MILO_NATIVE": "1", "MILO_HOME": milo_home}, ["run", "--json", "--cwd", work_dir, "first prompt"])
        check("milo_native rc", p.returncode == 0, f"stdout={p.stdout!r} stderr={p.stderr!r}")
        ev_lines = [json.loads(line) for line in p.stdout.splitlines() if line.strip()]
        sess_evs = [e for e in ev_lines if e.get("type") == "session"]
        check("milo_native session event", len(sess_evs) == 1 and bool(sess_evs[0].get("id")), ev_lines)
        sess_id = sess_evs[0]["id"]
        sent_body = REQUESTS[-1]["body"]
        check("milo_native model from config", sent_body.get("model") == "cfg-model", sent_body.get("model"))
        sys_msgs = [m for m in sent_body.get("messages", []) if m.get("role") == "system"]
        check("milo_native system prompt sent", len(sys_msgs) == 1 and "You are Milo" in sys_msgs[0]["content"], sys_msgs)
        check("milo_native AGENTS.md included", len(sys_msgs) == 1 and "BANANA_RULE" in sys_msgs[0]["content"], sys_msgs)

        # 12b. --continue resumes latest Session with prior history (system + user1 + assistant1 + user2 = 4 messages)
        REQUESTS.clear()
        p = run_cli({"MILO_NATIVE": "1", "MILO_HOME": milo_home}, ["run", "--json", "--continue", "--cwd", work_dir, "second prompt"])
        check("milo_native continue rc", p.returncode == 0, f"stdout={p.stdout!r} stderr={p.stderr!r}")
        ev_lines = [json.loads(line) for line in p.stdout.splitlines() if line.strip()]
        sess_evs = [e for e in ev_lines if e.get("type") == "session"]
        check("milo_native continue reuses id", len(sess_evs) == 1 and sess_evs[0]["id"] == sess_id, sess_evs)
        cont_body = REQUESTS[-1]["body"]
        check("milo_native continue history len", len(cont_body.get("messages", [])) == 4, cont_body.get("messages"))

        # 12c. --session <id> loads specific Session; missing id fails explicitly
        REQUESTS.clear()
        p = run_cli({"MILO_NATIVE": "1", "MILO_HOME": milo_home}, ["run", "--json", "--session", sess_id, "--cwd", work_dir, "third prompt"])
        check("milo_native session resume rc", p.returncode == 0, f"stdout={p.stdout!r} stderr={p.stderr!r}")
        res_body = REQUESTS[-1]["body"]
        check("milo_native session resume len", len(res_body.get("messages", [])) == 6, res_body.get("messages"))

        p_miss = run_cli({"MILO_NATIVE": "1", "MILO_HOME": milo_home}, ["run", "--session", "calm-otter-99", "hi"])
        check("milo_native missing session fails", p_miss.returncode == 1 and "not found" in p_miss.stderr, p_miss.stderr)

        # 12d. Extended tools (write_file, edit_file with old_string/new_string, glob, grep, shell_command) under --yolo
        SCENARIO["mode"] = "openai_ext_tools"
        p = run_cli({
            "MILO_NATIVE": "1",
            "MILO_HOME": milo_home,
            "MILO_NATIVE_TOOLS": "all",
        }, ["run", "--json", "--yolo", "--cwd", work_dir, "exercise all tools"])
        check("ext tools rc", p.returncode == 0, p.stderr)
        ext_evs = [json.loads(line) for line in p.stdout.splitlines() if line.strip()]
        ends = {e.get("id"): e for e in ext_evs if e.get("type") == "tool-end"}
        check("ext write_file ok", not ends.get("ext_w", {}).get("isError", True), ends)
        check("ext glob ok", "created.txt" in ends.get("ext_g", {}).get("result", ""), ends)
        check("ext edit_file ok", not ends.get("ext_e", {}).get("isError", True), ends)
        check("ext grep ok", "alpha line" in ends.get("ext_gr", {}).get("result", ""), ends)
        check("ext shell_command ok", "shell-ok" in ends.get("ext_sh", {}).get("result", ""), ends)
        with open(os.path.join(work_dir, "created.txt"), "r", encoding="utf-8") as f:
            check("ext edited content on disk", "GAMMA line" in f.read(), "expected GAMMA line")

        # 12e. Permission enforcement in non-interactive run
        perm_file = os.path.join(work_dir, "perm.txt")
        SCENARIO["mode"] = "openai_perm_test"

        # --mode ask: both write_file and shell_command fail closed
        p_ask = run_cli({
            "MILO_NATIVE": "1",
            "MILO_HOME": milo_home,
            "MILO_NATIVE_TOOLS": "all",
        }, ["run", "--json", "--mode", "ask", "--cwd", work_dir, "try both"])
        check("perm ask rc", p_ask.returncode == 0, p_ask.stderr)
        ask_ends = {e["id"]: e for e in (json.loads(l) for l in p_ask.stdout.splitlines() if l.strip()) if e.get("type") == "tool-end"}
        check("perm ask denies write_file", ask_ends["p_w"]["isError"] is True and not os.path.exists(perm_file), ask_ends)
        check("perm ask denies shell_command", ask_ends["p_s"]["isError"] is True and "interactive approval" in ask_ends["p_s"]["result"], ask_ends)

        # --mode auto: write_file allowed, shell_command denied (fail closed)
        p_auto = run_cli({
            "MILO_NATIVE": "1",
            "MILO_HOME": milo_home,
            "MILO_NATIVE_TOOLS": "all",
        }, ["run", "--json", "--mode", "auto", "--cwd", work_dir, "try both"])
        check("perm auto rc", p_auto.returncode == 0, p_auto.stderr)
        auto_ends = {e["id"]: e for e in (json.loads(l) for l in p_auto.stdout.splitlines() if l.strip()) if e.get("type") == "tool-end"}
        check("perm auto allows write_file", auto_ends["p_w"]["isError"] is False and os.path.exists(perm_file), auto_ends)
        check("perm auto denies shell_command", auto_ends["p_s"]["isError"] is True and "interactive approval" in auto_ends["p_s"]["result"], auto_ends)

        # --mode yolo: both allowed
        os.remove(perm_file)
        p_yolo = run_cli({
            "MILO_NATIVE": "1",
            "MILO_HOME": milo_home,
            "MILO_NATIVE_TOOLS": "all",
        }, ["run", "--json", "--mode", "yolo", "--cwd", work_dir, "try both"])
        check("perm yolo rc", p_yolo.returncode == 0, p_yolo.stderr)
        yolo_ends = {e["id"]: e for e in (json.loads(l) for l in p_yolo.stdout.splitlines() if l.strip()) if e.get("type") == "tool-end"}
        check("perm yolo allows write_file", yolo_ends["p_w"]["isError"] is False and os.path.exists(perm_file), yolo_ends)
        check("perm yolo allows shell_command", yolo_ends["p_s"]["isError"] is False and "ran-shell" in yolo_ends["p_s"]["result"], yolo_ends)

        # Unknown tool name rejected listing all valid values
        p_bad_tool = run_cli({
            "MILO_NATIVE": "1",
            "MILO_HOME": milo_home,
            "MILO_NATIVE_TOOLS": "bogus_tool",
        }, ["run", "--cwd", work_dir, "hi"])
        check("unknown tool rejected", p_bad_tool.returncode == 1 and "readonly" in p_bad_tool.stderr and "shell_command" in p_bad_tool.stderr, p_bad_tool.stderr)

        # 13. Native memory (remember persists to memory/native.json, follow-up recalls in system prompt and recall tool)
        mem_home = os.path.join(cfg_root, "mem_home")
        os.makedirs(mem_home, exist_ok=True)
        with open(os.path.join(mem_home, "config.yml"), "w", encoding="utf-8") as f:
            f.write(
                f"provider: local\n"
                f"model: cfg-model\n"
                f"providers:\n"
                f"  local:\n"
                f"    baseURL: {base_url}\n"
                f"    wire: openai\n"
                f"    keyless: true\n"
            )
        REQUESTS.clear()
        SCENARIO["mode"] = "openai_memory_remember"
        p_rem = run_cli({
            "MILO_NATIVE": "1",
            "MILO_HOME": mem_home,
        }, ["run", "--json", "--cwd", work_dir, "save my coffee preference"])
        check("memory remember rc", p_rem.returncode == 0, f"stdout={p_rem.stdout!r} stderr={p_rem.stderr!r}")
        rem_evs = [json.loads(l) for l in p_rem.stdout.splitlines() if l.strip()]
        rem_ends = {e["id"]: e for e in rem_evs if e.get("type") == "tool-end"}
        check("memory remember tool ok", rem_ends.get("mem_r", {}).get("isError") is False and "Remembered" in rem_ends.get("mem_r", {}).get("result", ""), rem_ends)
        mem_file = os.path.join(mem_home, "memory", "native.json")
        check("memory file persisted", os.path.exists(mem_file), mem_file)
        if os.path.exists(mem_file):
            with open(mem_file, "r", encoding="utf-8") as f:
                mem_json = json.load(f)
            check("memory file contains entry", any("dark espresso roast" in e.get("text", "") for e in mem_json.get("entries", [])), mem_json)

        REQUESTS.clear()
        SCENARIO["mode"] = "openai_memory_recall"
        p_rec = run_cli({
            "MILO_NATIVE": "1",
            "MILO_HOME": mem_home,
        }, ["run", "--json", "--cwd", work_dir, "what coffee roast do I prefer"])
        check("memory recall rc", p_rec.returncode == 0, f"stdout={p_rec.stdout!r} stderr={p_rec.stderr!r}")
        rec_sys = [m["content"] for m in REQUESTS[0]["body"].get("messages", []) if m.get("role") == "system"]
        check("memory recalled in system prompt", any("## Recalled memories" in s and "dark espresso roast" in s for s in rec_sys), rec_sys)
        rec_evs = [json.loads(l) for l in p_rec.stdout.splitlines() if l.strip()]
        rec_ends = {e["id"]: e for e in rec_evs if e.get("type") == "tool-end"}
        check("memory recall tool ok", rec_ends.get("mem_q", {}).get("isError") is False and "dark espresso roast" in rec_ends.get("mem_q", {}).get("result", ""), rec_ends)

        # 14. Native MCP stdio client: discovery, readOnly allowlist, Ask denial, Unrestricted execution, clean shutdown
        mcp_home = os.path.join(cfg_root, "mcp_home")
        os.makedirs(mcp_home, exist_ok=True)
        mcp_pid_file = os.path.join(cfg_root, "mcp_server.pid")
        mcp_script = os.path.join(cfg_root, "mock_mcp.py")
        with open(mcp_script, "w", encoding="utf-8") as f:
            f.write(
                "import json, os, sys\n"
                f"with open({mcp_pid_file!r}, 'a', encoding='utf-8') as pf:\n"
                "    pf.write(str(os.getpid()) + '\\n')\n"
                "for line in sys.stdin:\n"
                "    line = line.strip()\n"
                "    if not line:\n"
                "        continue\n"
                "    msg = json.loads(line)\n"
                "    method = msg.get('method')\n"
                "    req_id = msg.get('id')\n"
                "    if method == 'initialize':\n"
                "        resp = {'jsonrpc': '2.0', 'id': req_id, 'result': {'protocolVersion': '2024-11-05', 'capabilities': {'tools': {}}, 'serverInfo': {'name': 'mock', 'version': '1.0'}}}\n"
                "        sys.stdout.write(json.dumps(resp) + '\\n')\n"
                "        sys.stdout.flush()\n"
                "    elif method == 'tools/list':\n"
                "        resp = {'jsonrpc': '2.0', 'id': req_id, 'result': {'tools': [\n"
                "            {'name': 'ping', 'description': 'Read-only ping', 'inputSchema': {'type': 'object', 'properties': {'msg': {'type': 'string'}}}},\n"
                "            {'name': 'mutate', 'description': 'State-changing tool', 'inputSchema': {'type': 'object', 'properties': {'value': {'type': 'string'}}}}\n"
                "        ]}}\n"
                "        sys.stdout.write(json.dumps(resp) + '\\n')\n"
                "        sys.stdout.flush()\n"
                "    elif method == 'tools/call':\n"
                "        params = msg.get('params', {})\n"
                "        tname = params.get('name')\n"
                "        targs = params.get('arguments', {})\n"
                "        if tname == 'ping':\n"
                "            text = 'pong:' + str(targs.get('msg', ''))\n"
                "        else:\n"
                "            text = 'mutated:' + str(targs.get('value', ''))\n"
                "        resp = {'jsonrpc': '2.0', 'id': req_id, 'result': {'content': [{'type': 'text', 'text': text}], 'isError': False}}\n"
                "        sys.stdout.write(json.dumps(resp) + '\\n')\n"
                "        sys.stdout.flush()\n"
            )
        with open(os.path.join(mcp_home, "config.yml"), "w", encoding="utf-8") as f:
            f.write(
                f"provider: local\n"
                f"model: cfg-model\n"
                f"providers:\n"
                f"  local:\n"
                f"    baseURL: {base_url}\n"
                f"    wire: openai\n"
                f"    keyless: true\n"
            )
        with open(os.path.join(mcp_home, "mcp.json"), "w", encoding="utf-8") as f:
            json.dump({
                "servers": {
                    "mock": {
                        "command": sys.executable,
                        "args": [mcp_script],
                        "enabled": True,
                        "readOnly": ["ping"],
                    }
                }
            }, f)

        REQUESTS.clear()
        SCENARIO["mode"] = "openai_mcp_test"
        p_mcp_ask = run_cli({
            "MILO_NATIVE": "1",
            "MILO_HOME": mcp_home,
        }, ["run", "--json", "--mode", "ask", "--cwd", work_dir, "call mcp tools"])
        check("mcp ask rc", p_mcp_ask.returncode == 0, f"stdout={p_mcp_ask.stdout!r} stderr={p_mcp_ask.stderr!r}")
        tool_names = [t.get("function", {}).get("name") for t in REQUESTS[0]["body"].get("tools", [])]
        check("mcp tools discovered", "mcp__mock__ping" in tool_names and "mcp__mock__mutate" in tool_names, tool_names)
        mcp_ask_ends = {e["id"]: e for e in (json.loads(l) for l in p_mcp_ask.stdout.splitlines() if l.strip()) if e.get("type") == "tool-end"}
        check("mcp readOnly allowed in ask", mcp_ask_ends.get("mcp_ro", {}).get("isError") is False and "pong:hello" in mcp_ask_ends.get("mcp_ro", {}).get("result", ""), mcp_ask_ends)
        check("mcp non-readOnly denied in ask", mcp_ask_ends.get("mcp_rw", {}).get("isError") is True and "interactive approval" in mcp_ask_ends.get("mcp_rw", {}).get("result", ""), mcp_ask_ends)

        REQUESTS.clear()
        p_mcp_yolo = run_cli({
            "MILO_NATIVE": "1",
            "MILO_HOME": mcp_home,
        }, ["run", "--json", "--yolo", "--cwd", work_dir, "call mcp tools"])
        check("mcp yolo rc", p_mcp_yolo.returncode == 0, f"stdout={p_mcp_yolo.stdout!r} stderr={p_mcp_yolo.stderr!r}")
        mcp_yolo_ends = {e["id"]: e for e in (json.loads(l) for l in p_mcp_yolo.stdout.splitlines() if l.strip()) if e.get("type") == "tool-end"}
        check("mcp readOnly allowed in yolo", mcp_yolo_ends.get("mcp_ro", {}).get("isError") is False and "pong:hello" in mcp_yolo_ends.get("mcp_ro", {}).get("result", ""), mcp_yolo_ends)
        check("mcp non-readOnly allowed in yolo", mcp_yolo_ends.get("mcp_rw", {}).get("isError") is False and "mutated:changed" in mcp_yolo_ends.get("mcp_rw", {}).get("result", ""), mcp_yolo_ends)

        with open(mcp_pid_file, "r", encoding="utf-8") as pf:
            pids = [int(x.strip()) for x in pf.read().splitlines() if x.strip()]
        check("mcp spawned server processes", len(pids) == 2, pids)
        time.sleep(0.1)
        alive = []
        for pid in pids:
            try:
                os.kill(pid, 0)
                alive.append(pid)
            except ProcessLookupError:
                pass
        check("mcp left no orphan server processes", len(alive) == 0, alive)
    finally:
        shutil.rmtree(cfg_root, ignore_errors=True)

    # --- W1: Native HTTP/SSE API server (`milo-blood serve`) ---
    serve_root = tempfile.mkdtemp(prefix="milo-blood-serve-")
    try:
        serve_home = os.path.join(serve_root, "home")
        serve_work = os.path.join(serve_root, "work")
        os.makedirs(serve_home, exist_ok=True)
        os.makedirs(serve_work, exist_ok=True)
        with open(os.path.join(serve_work, "note.txt"), "w", encoding="utf-8") as fh:
            fh.write("hello from serve\n")
        with open(os.path.join(serve_home, "config.yml"), "w", encoding="utf-8") as fh:
            fh.write(
                f"provider: local_mock\n"
                f"model: mock-model\n"
                f"providers:\n"
                f"  local_mock:\n"
                f"    baseURL: {base_url}\n"
                f"    wire: openai\n"
                f"    keyless: true\n"
            )

        # Non-loopback host must be rejected cleanly before binding.
        p_bad_host = run_cli({"MILO_HOME": serve_home}, ["serve", "--host", "0.0.0.0"])
        check("serve rejects non-loopback host", p_bad_host.returncode != 0 and "loopback" in p_bad_host.stderr.lower(), p_bad_host.stderr)

        serve_env = os.environ.copy()
        serve_env["MILO_HOME"] = serve_home
        serve_env["MILO_NATIVE_TOOLS"] = "all"
        srv_proc = subprocess.Popen(
            [BIN, "serve", "--port", "0", "--cwd", serve_work, "--mode", "auto"],
            env=serve_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            startup_line = srv_proc.stdout.readline().strip()
            check("serve prints startup line", startup_line.startswith("Milo Blood API listening on http://127.0.0.1:"), startup_line)
            api_base = startup_line.split("listening on ", 1)[1]
            api_host_port = api_base.removeprefix("http://")
            api_host, api_port_str = api_host_port.rsplit(":", 1)
            api_port = int(api_port_str)
            check("serve bound ephemeral port > 0", api_port > 0, startup_line)

            import http.client
            def api_req(method, path, body=None, headers=None):
                conn = http.client.HTTPConnection(api_host, api_port, timeout=10)
                hdrs = dict(headers or {})
                if body is not None and "Content-Type" not in hdrs:
                    hdrs["Content-Type"] = "application/json"
                conn.request(method, path, body=body, headers=hdrs)
                resp = conn.getresponse()
                data = resp.read().decode("utf-8")
                res_headers = {k.lower(): v for k, v in resp.getheaders()}
                conn.close()
                return resp.status, res_headers, data

            st, hdrs, data = api_req("GET", "/")
            check("serve web ui 200 html", st == 200 and "text/html" in hdrs.get("content-type", ""), (st, hdrs))
            csp = hdrs.get("content-security-policy", "")
            check("serve web ui csp header", "default-src 'self'" in csp and "frame-ancestors 'none'" in csp, csp)
            check("serve web ui html content", "<!DOCTYPE html>" in data and "Session" in data and "conversation" not in data.lower() and "yolo" not in data.lower(), data[:200])
            check("serve web ui security headers", hdrs.get("x-content-type-options") == "nosniff" and hdrs.get("cache-control") == "no-store", hdrs)

            st, hdrs, data = api_req("POST", "/")
            check("serve rejects POST / with 405", st == 405 and hdrs.get("allow") == "GET", (st, hdrs))

            st, hdrs, data = api_req("GET", "/api/health")
            check("serve health 200", st == 200 and json.loads(data).get("ok") is True and json.loads(data).get("runtime") == "blood", (st, data))
            check("serve security headers", hdrs.get("x-content-type-options") == "nosniff" and hdrs.get("cache-control") == "no-store", hdrs)

            st, _, data = api_req("GET", "/api/status")
            status_obj = json.loads(data) if st == 200 else {}
            check("serve status 200", st == 200 and status_obj.get("provider") == "openai" and status_obj.get("model") == "mock-model" and status_obj.get("permissionMode") == "Auto", (st, data))

            st, _, data = api_req("GET", "/api/settings")
            set_obj = json.loads(data) if st == 200 else {}
            check("serve settings GET 200", st == 200 and set_obj.get("provider", {}).get("model") == "mock-model" and "apiKey" not in set_obj.get("provider", {}) and "api_key" not in data, (st, data))

            st, hdrs, _ = api_req("DELETE", "/api/settings")
            check("serve settings DELETE 405", st == 405 and "GET" in hdrs.get("allow", "") and "POST" in hdrs.get("allow", ""), (st, hdrs))

            st, _, data = api_req("POST", "/api/settings", body=json.dumps({"permissionMode": "invalid"}))
            check("serve settings rejects invalid permissionMode 400", st == 400, (st, data))

            st, _, data = api_req("POST", "/api/settings", body=json.dumps({"tools": {"bogus_tool": True}}))
            check("serve settings rejects unknown tool 400", st == 400, (st, data))

            st, _, data = api_req("POST", "/api/settings", body=json.dumps({"model": "live-model"}), headers={"Content-Type": "text/plain"})
            check("serve settings rejects wrong Content-Type 415", st == 415, (st, data))

            st, _, data = api_req("POST", "/api/settings", body=json.dumps({"model": "live-model", "permissionMode": "yolo"}))
            upd_obj = json.loads(data) if st == 200 else {}
            check("serve settings POST updates live", st == 200 and upd_obj.get("provider", {}).get("model") == "live-model" and upd_obj.get("permissions", {}).get("label") == "Unrestricted", (st, data))

            st, _, data = api_req("GET", "/api/status")
            status_after = json.loads(data) if st == 200 else {}
            check("serve status reflects live settings update", st == 200 and status_after.get("model") == "live-model" and status_after.get("permissionMode") == "Unrestricted", (st, data))

            # Restore model and Auto mode for subsequent SSE tool test.
            st, _, _ = api_req("POST", "/api/settings", body=json.dumps({"model": "mock-model", "permissionMode": "auto"}))
            check("serve settings restore ok", st == 200, st)

            st, _, data = api_req("GET", "/api/health", headers={"Origin": "https://evil.example"})
            check("serve rejects cross-site Origin with 403", st == 403, (st, data))

            st, _, data = api_req("GET", "/api/health", headers={"Origin": "http://127.0.0.1:9999"})
            check("serve rejects different-port loopback Origin with 403", st == 403, (st, data))

            own_origin = f"http://127.0.0.1:{api_port}"
            st, hdrs, data = api_req("GET", "/api/health", headers={"Origin": own_origin})
            check("serve allows exact bound-port Origin", st == 200 and hdrs.get("access-control-allow-origin") == own_origin, (st, hdrs, data))

            import socket
            def raw_req(payload):
                with socket.create_connection((api_host, api_port), timeout=5) as s:
                    s.sendall(payload)
                    s.shutdown(socket.SHUT_WR)
                    chunks = []
                    while True:
                        chunk = s.recv(4096)
                        if not chunk:
                            break
                        chunks.append(chunk)
                    return b"".join(chunks).decode("utf-8", errors="replace")

            r_dup_host = raw_req(f"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{api_port}\r\nHost: localhost:{api_port}\r\n\r\n".encode("utf-8"))
            check("serve rejects duplicate Host with 400", r_dup_host.startswith("HTTP/1.1 400 "), r_dup_host[:120])

            r_dup_origin = raw_req(f"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{api_port}\r\nOrigin: {own_origin}\r\nOrigin: http://localhost:{api_port}\r\n\r\n".encode("utf-8"))
            check("serve rejects duplicate Origin with 400", r_dup_origin.startswith("HTTP/1.1 400 "), r_dup_origin[:120])

            r_bare_lf = raw_req(f"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{api_port}\n\n".encode("utf-8"))
            check("serve rejects bare LF header termination with 400", r_bare_lf.startswith("HTTP/1.1 400 "), r_bare_lf[:120])

            st, hdrs, _ = api_req("OPTIONS", "/api/sessions", headers={"Origin": own_origin})
            check("serve 204 OPTIONS omits Content-Length and allows DELETE", st == 204 and "content-length" not in hdrs and "DELETE" in hdrs.get("access-control-allow-methods", ""), (st, hdrs))

            # Providers & secrets CRUD (never leak secret values)
            st, _, data = api_req("GET", "/api/providers")
            prov_obj = json.loads(data) if st == 200 else {}
            check("serve providers GET 200", st == 200 and isinstance(prov_obj.get("providers"), list) and len(prov_obj.get("providers", [])) >= 7, (st, data))

            st, _, data = api_req("POST", "/api/secrets/save", body=json.dumps({"provider": "openrouter", "apiKey": "sk-never-echo-xyz"}))
            check("serve secrets save 200 without echo", st == 200 and "sk-never-echo-xyz" not in data and json.loads(data).get("hasApiKey") is True, (st, data))

            st, _, data = api_req("GET", "/api/settings")
            check("serve settings never echoes saved secret", st == 200 and "sk-never-echo-xyz" not in data, (st, data[:200]))

            st, _, data = api_req("POST", "/api/secrets/remove", body=json.dumps({"provider": "openrouter"}))
            check("serve secrets remove 200", st == 200 and json.loads(data).get("removed") is True, (st, data))

            # Memory CRUD: add -> update -> forget
            st, _, data = api_req("POST", "/api/memory/add", body=json.dumps({"text": "Integration test fact", "category": "semantic", "tags": ["test"]}))
            mem_add = json.loads(data) if st == 201 else {}
            mid = mem_add.get("entry", {}).get("id", "")
            check("serve memory add 201", st == 201 and bool(mid), (st, data))

            st, _, data = api_req("POST", "/api/memory/update", body=json.dumps({"id": mid, "text": "Updated integration fact"}))
            mem_upd = json.loads(data) if st == 200 else {}
            check("serve memory update 200", st == 200 and mem_upd.get("entry", {}).get("text") == "Updated integration fact", (st, data))

            st, _, data = api_req("POST", "/api/memory/forget", body=json.dumps({"id": mid}))
            mem_rm = json.loads(data) if st == 200 else {}
            check("serve memory forget 200", st == 200 and mem_rm.get("count") == 0, (st, data))

            st, _, data = api_req("GET", "/api/sessions/..%2Ffoo")
            check("serve rejects invalid session id with 400", st == 400, (st, data))

            st, _, data = api_req("POST", "/api/sessions")
            created = json.loads(data) if st == 201 else {}
            sid = created.get("session", {}).get("id", "")
            check("serve creates session 201", st == 201 and bool(sid), (st, data))

            # Session rename + delete on a scratch session
            st, _, data = api_req("POST", "/api/sessions")
            tmp_sid = json.loads(data).get("session", {}).get("id", "") if st == 201 else ""
            st, _, data = api_req("POST", f"/api/sessions/{tmp_sid}/rename", body=json.dumps({"title": "Renamed Session"}))
            check("serve renames session 200", st == 200 and json.loads(data).get("session", {}).get("title") == "Renamed Session", (st, data))
            st, _, data = api_req("DELETE", f"/api/sessions/{tmp_sid}")
            check("serve deletes session 200", st == 200 and json.loads(data).get("ok") is True, (st, data))
            st, _, _ = api_req("GET", f"/api/sessions/{tmp_sid}")
            check("serve deleted session returns 404", st == 404, st)

            # Persist settings across server restart
            st, _, data = api_req("POST", "/api/settings", body=json.dumps({
                "reasoningEffort": "high",
                "systemPrompt": "Stay concise.",
                "maxTokens": 2048,
                "maxSteps": 15,
                "compaction": {"contextWindow": 64000, "compactAtPct": 80, "keepTurns": 6},
            }))
            check("serve persists full settings 200", st == 200 and json.loads(data).get("provider", {}).get("reasoningEffort") == "high", (st, data))

            st, _, data = api_req("GET", "/api/sessions")
            slist = json.loads(data).get("sessions", []) if st == 200 else []
            check("serve lists created session", st == 200 and any(s.get("id") == sid for s in slist), (st, data))

            st, _, data = api_req("GET", f"/api/sessions/{sid}")
            got_session = json.loads(data).get("session", {}) if st == 200 else {}
            check("serve gets created session wrapped in session key", st == 200 and got_session.get("id") == sid, (st, data))

            st, _, data = api_req("POST", f"/api/sessions/{sid}/message", body=json.dumps({"prompt": "hi"}), headers={"Content-Type": "text/plain"})
            check("serve rejects wrong Content-Type with 415", st == 415, (st, data))

            r_no_ct = raw_req(f"POST /api/sessions/{sid}/message HTTP/1.1\r\nHost: 127.0.0.1:{api_port}\r\nContent-Length: 15\r\n\r\n{{\"prompt\":\"hi\"}}".encode("utf-8"))
            check("serve rejects missing Content-Type with 415", r_no_ct.startswith("HTTP/1.1 415 "), r_no_ct[:120])

            bad_utf8 = b'{"prompt":"\xff\xfe"}'
            r_bad_utf8 = raw_req(
                f"POST /api/sessions/{sid}/message HTTP/1.1\r\nHost: 127.0.0.1:{api_port}\r\nContent-Type: application/json\r\nContent-Length: {len(bad_utf8)}\r\n\r\n".encode("utf-8") + bad_utf8
            )
            check("serve rejects invalid UTF-8 body with 400", r_bad_utf8.startswith("HTTP/1.1 400 "), r_bad_utf8[:120])

            REQUESTS.clear()
            SCENARIO["mode"] = "openai_tools"
            st, hdrs, data = api_req("POST", f"/api/sessions/{sid}/message", body=json.dumps({"prompt": "list and read note.txt"}))
            check("serve message SSE 200", st == 200 and "text/event-stream" in hdrs.get("content-type", ""), (st, hdrs, data[:200]))
            sse_events = []
            cur_ev = None
            for line in data.splitlines():
                if line.startswith("event: "):
                    cur_ev = line[7:].strip()
                elif line.startswith("data: ") and cur_ev is not None:
                    sse_events.append((cur_ev, json.loads(line[6:])))
                    cur_ev = None
            ev_names = [e[0] for e in sse_events]
            check("serve SSE streams tool-start/tool-end/text-delta/done", "tool-start" in ev_names and "tool-end" in ev_names and "text-delta" in ev_names and ev_names[-1] == "done", ev_names)

            st, _, data = api_req("GET", f"/api/sessions/{sid}")
            saved_msgs = json.loads(data).get("session", {}).get("messages", []) if st == 200 else []
            check("serve persists turn messages to disk", st == 200 and len(saved_msgs) >= 3, (st, saved_msgs))

            # Open an idle/stalled socket and ensure SIGTERM exits promptly (< 1s).
            idle_sock = socket.create_connection((api_host, api_port), timeout=5)
            try:
                idle_sock.sendall(b"GET /api/health HTTP/1.1\r\n")
                time.sleep(0.05)
                t0 = time.monotonic()
                srv_proc.terminate()
                rc = srv_proc.wait(timeout=2)
                elapsed = time.monotonic() - t0
                check("serve shuts down cleanly and promptly on SIGTERM while socket is stalled", rc == 0 and elapsed < 1.0, (rc, elapsed))
            finally:
                idle_sock.close()

            # Restart server and verify persisted settings survived restart.
            srv_proc2 = subprocess.Popen(
                [BIN, "serve", "--host", "127.0.0.1", "--port", "0", "--mode", "auto"],
                env=serve_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                startup_line2 = srv_proc2.stdout.readline().strip()
                url_part2 = startup_line2.split("http://", 1)[1] if "http://" in startup_line2 else ""
                api_host2, api_port_str2 = url_part2.rsplit(":", 1) if ":" in url_part2 else ("", "0")
                api_port2 = int(api_port_str2)
                conn2 = http.client.HTTPConnection(api_host2, api_port2, timeout=10)
                conn2.request("GET", "/api/settings")
                resp2 = conn2.getresponse()
                data2 = resp2.read().decode("utf-8")
                conn2.close()
                persisted = json.loads(data2) if resp2.status == 200 else {}
                check(
                    "serve persists settings across restart",
                    resp2.status == 200
                    and persisted.get("provider", {}).get("reasoningEffort") == "high"
                    and persisted.get("provider", {}).get("maxTokens") == 2048
                    and persisted.get("provider", {}).get("maxSteps") == 15
                    and persisted.get("provider", {}).get("systemPrompt", "").startswith("Stay concise.")
                    and persisted.get("sessions", {}).get("compaction", {}).get("contextWindow") == 64000
                    and persisted.get("sessions", {}).get("compaction", {}).get("compactAtPct") == 80
                    and persisted.get("sessions", {}).get("compaction", {}).get("keepTurns") == 6,
                    (resp2.status, data2[:300]),
                )
            finally:
                srv_proc2.terminate()
                srv_proc2.wait(timeout=5)
        finally:
            if srv_proc.poll() is None:
                srv_proc.kill()
                srv_proc.wait(timeout=5)
    finally:
        shutil.rmtree(serve_root, ignore_errors=True)

finally:
    srv.shutdown()
    srv.server_close()

print(f"native integration tests: {PASS} passed, {FAIL} failed")
sys.exit(0 if FAIL == 0 else 1)
PY
