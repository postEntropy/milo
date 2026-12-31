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
    def do_GET(self):
        if self.path == "/m19-fixture.html":
            html = b"<!doctype html><html><head><style>.x{color:red}</style></head><body><h1>Fixture Title</h1><script>evil()</script><p>Hello &amp; world</p></body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("content-length", "0"))
        raw = self.rfile.read(length).decode("utf-8")
        with LOCK:
            REQUESTS.append({
                "path": self.path,
                "auth": self.headers.get("authorization"),
                "chatgpt_account_id": self.headers.get("chatgpt-account-id"),
                "originator": self.headers.get("originator"),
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
        elif mode == "openai_m19_tools":
            body = json.loads(raw)
            msgs = body.get("messages", [])
            tool_msgs = [m for m in msgs if m.get("role") == "tool"]
            if len(tool_msgs) == 0:
                args_str = json.dumps({"url": f"http://127.0.0.1:{self.server.server_port}/m19-fixture.html", "max_chars": 500})
                payload = json.dumps({
                    "choices": [{
                        "delta": {
                            "tool_calls": [{
                                "index": 0,
                                "id": "call_fetch_1",
                                "type": "function",
                                "function": {"name": "fetch_url", "arguments": args_str},
                            }]
                        }
                    }]
                })
                send_chunk(f"data: {payload}\n\n".encode("utf-8"))
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
            elif len(tool_msgs) == 1:
                args_str = json.dumps({"path": "tiny.png"})
                payload = json.dumps({
                    "choices": [{
                        "delta": {
                            "tool_calls": [{
                                "index": 0,
                                "id": "call_img_1",
                                "type": "function",
                                "function": {"name": "view_image", "arguments": args_str},
                            }]
                        }
                    }]
                })
                send_chunk(f"data: {payload}\n\n".encode("utf-8"))
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
            else:
                combined = " || ".join(m.get("content", "") for m in tool_msgs)
                send_chunk(f"data: {json.dumps({'choices':[{'delta':{'content': 'm19 ok :: ' + combined}}]})}\n\n".encode("utf-8"))
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
        elif mode == "openai_m18_tools":
            body = json.loads(raw)
            msgs = body.get("messages", [])
            tool_msgs = [m for m in msgs if m.get("role") == "tool"]
            if len(tool_msgs) == 0:
                patch = "*** Begin Patch\n*** Update File: note.txt\n@@\n line1\n-old\n+patched\n*** Add File: created.txt\n+from patch\n*** End Patch"
                args_str = json.dumps({"patch": patch})
                payload = json.dumps({
                    "choices": [{
                        "delta": {
                            "tool_calls": [{
                                "index": 0,
                                "id": "call_patch_1",
                                "type": "function",
                                "function": {"name": "apply_patch", "arguments": args_str},
                            }]
                        }
                    }]
                })
                send_chunk(f"data: {payload}\n\n".encode("utf-8"))
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
            elif len(tool_msgs) == 1:
                args_str = json.dumps({"action": "diff"})
                payload = json.dumps({
                    "choices": [{
                        "delta": {
                            "tool_calls": [{
                                "index": 0,
                                "id": "call_git_1",
                                "type": "function",
                                "function": {"name": "git", "arguments": args_str},
                            }]
                        }
                    }]
                })
                send_chunk(f"data: {payload}\n\n".encode("utf-8"))
                send_chunk(b'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
                send_chunk(b'data: [DONE]\n\n')
            else:
                send_chunk(b'data: {"choices":[{"delta":{"content":"m18 done"}}]}\n\n')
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
        elif mode == "openai_write_once":
            body = json.loads(raw)
            msgs = body.get("messages", [])
            last_role = msgs[-1].get("role") if msgs else ""
            target = SCENARIO.get("target_file", "approved.txt")
            if last_role == "user":
                calls = [
                    {"index": 0, "id": f"w_{target}", "function": {"name": "write_file", "arguments": json.dumps({"path": target, "content": f"hello-{target}"})}},
                ]
                send_chunk(f'data: {json.dumps({"choices": [{"delta": {"tool_calls": calls}, "finish_reason": "tool_calls"}]})}\n\n'.encode("utf-8"))
                send_chunk(b'data: [DONE]\n\n')
            else:
                send_chunk(b'data: {"choices":[{"delta":{"content":"write done"}}]}\n\n')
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

    # ChatGPT Codex OAuth & multi-account switching via serve + loopback Responses fixture
    cg_root = tempfile.mkdtemp(prefix="milo-blood-chatgpt-")
    try:
        cg_cfg_path = os.path.join(cg_root, "config.yml")
        cg_auth_path = os.path.join(cg_root, "auth.json")
        with open(cg_cfg_path, "w", encoding="utf-8") as fh:
            fh.write(
                f"provider: chatgpt\n"
                f"model: gpt-5-codex\n"
                f"systemPrompt: Be direct.\n"
                f"providers:\n"
                f"  chatgpt:\n"
                f"    name: ChatGPT (Codex)\n"
                f"    baseURL: http://127.0.0.1:{port}/backend-api/codex\n"
                f"    wire: responses\n"
                f"    oauth: chatgpt\n"
            )
        cg_auth = {
            "providers": {"anthropic": "sk-preserve-ant"},
            "gateways": {"telegram": {"enabled": True}},
            "search": {"provider": "tavily"},
            "chatgptAccounts": [
                {
                    "accessToken": "at-acct-one",
                    "refreshToken": "rt-acct-one",
                    "idToken": "id-acct-one",
                    "accountId": "ws-one",
                    "userId": "u-one",
                    "email": "one@example.com",
                    "planType": "plus",
                    "expiresAt": 1999999999000,
                },
                {
                    "accessToken": "at-acct-two",
                    "refreshToken": "rt-acct-two",
                    "idToken": "id-acct-two",
                    "accountId": "ws-two",
                    "userId": "u-two",
                    "email": "two@example.com",
                    "planType": "pro",
                    "expiresAt": 1999999999000,
                },
            ],
            "chatgptActiveAccountId": "ws-one:u-one",
        }
        with open(cg_auth_path, "w", encoding="utf-8") as fh:
            json.dump(cg_auth, fh)

        cg_env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": cg_root,
            "MILO_HOME": cg_root,
            "TMPDIR": cg_root,
        }
        cg_proc = subprocess.Popen(
            [BIN, "serve", "--host", "127.0.0.1", "--port", "0"],
            env=cg_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            startup_line = cg_proc.stdout.readline().strip()
            url_part = startup_line.split("http://", 1)[1] if "http://" in startup_line else ""
            cg_host, cg_port_str = url_part.rsplit(":", 1) if ":" in url_part else ("", "0")
            cg_port = int(cg_port_str)
            check("serve chatgpt starts cleanly", cg_port > 0, (startup_line, cg_proc.poll()))

            import http.client
            def cg_req(method, path, payload=None):
                conn = http.client.HTTPConnection(cg_host, cg_port, timeout=10)
                headers = {}
                body = None
                if payload is not None:
                    headers["Content-Type"] = "application/json"
                    body = json.dumps(payload)
                conn.request(method, path, body=body, headers=headers)
                resp = conn.getresponse()
                data = resp.read().decode("utf-8")
                conn.close()
                return resp.status, data

            st_code, st_body = cg_req("GET", "/api/chatgpt/status")
            st_json = json.loads(st_body) if st_code == 200 else {}
            check(
                "GET /api/chatgpt/status returns safe account summaries",
                st_code == 200
                and st_json.get("signedIn") is True
                and st_json.get("activeAccountId") == "ws-one:u-one"
                and st_json.get("planName") == "Plus"
                and len(st_json.get("accounts", [])) == 2
                and "at-acct-one" not in st_body
                and "rt-acct-one" not in st_body
                and "id-acct-one" not in st_body,
                (st_code, st_body[:300]),
            )

            set_code, set_body = cg_req("GET", "/api/settings")
            set_json = json.loads(set_body) if set_code == 200 else {}
            check(
                "GET /api/settings includes safe chatgpt section",
                set_code == 200
                and set_json.get("chatgpt", {}).get("signedIn") is True
                and "at-acct-one" not in set_body
                and "rt-acct-one" not in set_body
                and "id-acct-one" not in set_body,
                (set_code, set_body[:300]),
            )

            with LOCK:
                REQUESTS.clear()
                SCENARIO["mode"] = "responses_ok"

            cr_code, cr_body = cg_req("POST", "/api/sessions", {})
            sess_id = json.loads(cr_body).get("session", {}).get("id", "") if cr_code in (200, 201) else ""
            check("chatgpt serve creates session", bool(sess_id), (cr_code, cr_body[:200]))

            msg_code, msg_body = cg_req("POST", f"/api/sessions/{sess_id}/message", {"prompt": "hi chatgpt"})
            with LOCK:
                first_req = REQUESTS[-1] if REQUESTS else {}
            check(
                "chatgpt serve sends bearer token, ChatGPT-Account-Id, originator, store:false, and instructions",
                msg_code == 200
                and first_req.get("path") == "/backend-api/codex/responses"
                and first_req.get("auth") == "Bearer at-acct-one"
                and first_req.get("chatgpt_account_id") == "ws-one"
                and first_req.get("originator") == "codex_cli_rs"
                and first_req.get("body", {}).get("store") is False
                and "Be direct." in str(first_req.get("body", {}).get("instructions", "")),
                (msg_code, first_req),
            )

            sw_code, sw_body = cg_req("POST", "/api/chatgpt/switch", {"accountId": "ws-two:u-two"})
            sw_json = json.loads(sw_body) if sw_code == 200 else {}
            with open(cg_auth_path, "r", encoding="utf-8") as fh:
                updated_auth = json.load(fh)
            check(
                "POST /api/chatgpt/switch updates active account and preserves unrelated auth.json keys",
                sw_code == 200
                and sw_json.get("activeAccountId") == "ws-two:u-two"
                and sw_json.get("planName") == "Pro"
                and "at-acct-two" not in sw_body
                and updated_auth.get("chatgptActiveAccountId") == "ws-two:u-two"
                and updated_auth.get("providers", {}).get("anthropic") == "sk-preserve-ant"
                and updated_auth.get("gateways", {}).get("telegram", {}).get("enabled") is True
                and updated_auth.get("search", {}).get("provider") == "tavily",
                (sw_code, sw_body[:300], updated_auth.keys()),
            )

            with LOCK:
                REQUESTS.clear()
                SCENARIO["mode"] = "responses_ok"

            msg2_code, msg2_body = cg_req("POST", f"/api/sessions/{sess_id}/message", {"prompt": "hi second account"})
            with LOCK:
                second_req = REQUESTS[-1] if REQUESTS else {}
            check(
                "chatgpt serve uses switched account token and account id live without restart",
                msg2_code == 200
                and second_req.get("auth") == "Bearer at-acct-two"
                and second_req.get("chatgpt_account_id") == "ws-two",
                (msg2_code, second_req),
            )
        finally:
            cg_proc.terminate()
            try:
                cg_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                cg_proc.kill()
                cg_proc.wait(timeout=5)
    finally:
        shutil.rmtree(cg_root, ignore_errors=True)

    # Interactive Web tool approvals, non-blocking health probe, and server-side cancel
    m17_root = tempfile.mkdtemp(prefix="milo-blood-m17-")
    try:
        m17_home = os.path.join(m17_root, "home")
        m17_ws = os.path.join(m17_root, "ws")
        m17_sessions = os.path.join(m17_root, "sessions")
        os.makedirs(m17_home, exist_ok=True)
        os.makedirs(m17_ws, exist_ok=True)
        os.makedirs(m17_sessions, exist_ok=True)
        with open(os.path.join(m17_home, "config.yml"), "w", encoding="utf-8") as fh:
            fh.write(
                f"provider: local\n"
                f"model: gpt-test\n"
                f"providers:\n"
                f"  local:\n"
                f"    baseURL: {base_url}\n"
                f"    wire: openai\n"
                f"    keyless: true\n"
            )

        m17_env = {
            **os.environ,
            "MILO_HOME": m17_home,
            "BLOOD_SESSIONS_DIR": m17_sessions,
            "MILO_NATIVE_TOOLS": "write_file",
            "OPENAI_BASE_URL": base_url,
            "OPENAI_API_KEY": "sk-m17-test",
            "OPENAI_MODEL": "gpt-test",
            "TMPDIR": m17_root,
        }
        m17_proc = subprocess.Popen(
            [BIN, "serve", "--host", "127.0.0.1", "--port", "0", "--cwd", m17_ws, "--mode", "ask"],
            env=m17_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            startup_line = m17_proc.stdout.readline().strip()
            url_part = startup_line.split("http://", 1)[1] if "http://" in startup_line else ""
            m17_host, m17_port_str = url_part.rsplit(":", 1) if ":" in url_part else ("", "0")
            m17_port = int(m17_port_str)
            check("m17 serve starts cleanly", m17_port > 0, (startup_line, m17_proc.poll()))

            import http.client
            def m17_req(method, path, payload=None):
                conn = http.client.HTTPConnection(m17_host, m17_port, timeout=10)
                headers = {}
                body = None
                if payload is not None:
                    headers["Content-Type"] = "application/json"
                    body = json.dumps(payload)
                conn.request(method, path, body=body, headers=headers)
                resp = conn.getresponse()
                data = resp.read().decode("utf-8")
                conn.close()
                return resp.status, data

            def m17_stream_events(sid, prompt, on_event=None):
                conn = http.client.HTTPConnection(m17_host, m17_port, timeout=15)
                conn.request("POST", f"/api/sessions/{sid}/message", body=json.dumps({"prompt": prompt}), headers={"Content-Type": "application/json"})
                resp = conn.getresponse()
                events = []
                ev_name = ""
                data_lines = []
                while True:
                    line = resp.readline()
                    if not line:
                        break
                    text = line.decode("utf-8").rstrip("\r\n")
                    if text == "":
                        if ev_name or data_lines:
                            raw_data = "\n".join(data_lines)
                            parsed = json.loads(raw_data) if raw_data else {}
                            ev = (ev_name, parsed)
                            events.append(ev)
                            if on_event:
                                on_event(ev_name, parsed)
                        ev_name = ""
                        data_lines = []
                    elif text.startswith("event:"):
                        ev_name = text[6:].strip()
                    elif text.startswith("data:"):
                        data_lines.append(text[5:].strip())
                conn.close()
                return resp.status, events

            # Validation on idle routes (415, 400, 404, 200 cancelled:false)
            bad_ct_code, _ = m17_req("POST", "/api/sessions/calm-otter-1/cancel")
            check("POST /cancel requires application/json", bad_ct_code == 415, bad_ct_code)
            idle_cancel_code, idle_cancel_body = m17_req("POST", "/api/sessions/calm-otter-1/cancel", {})
            idle_cancel_json = json.loads(idle_cancel_body) if idle_cancel_code == 200 else {}
            check("POST /cancel when idle returns cancelled:false", idle_cancel_code == 200 and idle_cancel_json.get("cancelled") is False, (idle_cancel_code, idle_cancel_body))
            bad_perm_code, _ = m17_req("POST", "/api/sessions/calm-otter-1/permission", {"requestId": "perm_1", "decision": "bogus"})
            check("POST /permission rejects invalid decision", bad_perm_code == 400, bad_perm_code)
            miss_perm_code, _ = m17_req("POST", "/api/sessions/calm-otter-1/permission", {"requestId": "perm_99", "decision": "deny"})
            check("POST /permission returns 404 when no pending request", miss_perm_code == 404, miss_perm_code)

            cr_code, cr_body = m17_req("POST", "/api/sessions", {})
            m17_sid = json.loads(cr_body).get("session", {}).get("id", "") if cr_code in (200, 201) else ""
            check("m17 creates session", bool(m17_sid), (cr_code, cr_body[:200]))

            # 1. allow_once + non-blocking GET /api/health while waiting for approval
            with LOCK:
                SCENARIO["mode"] = "openai_write_once"
                SCENARIO["target_file"] = "once.txt"
            health_during_wait = {}
            perm_reply = {}
            def on_allow_once(ev_name, data):
                if ev_name == "permission-request":
                    hc, hb = m17_req("GET", "/api/health")
                    health_during_wait["code"] = hc
                    health_during_wait["body"] = hb
                    pc, pb = m17_req("POST", f"/api/sessions/{m17_sid}/permission", {
                        "requestId": data.get("requestId", ""),
                        "decision": "allow_once",
                    })
                    perm_reply["code"] = pc
                    perm_reply["body"] = pb

            st_once, evs_once = m17_stream_events(m17_sid, "write once", on_allow_once)
            once_tool_end = [d for (e, d) in evs_once if e == "tool-end"]
            once_done = [d for (e, d) in evs_once if e == "done"]
            once_path = os.path.join(m17_ws, "once.txt")
            check(
                "allow_once answers health during wait, writes file, emits tool-end and done",
                st_once == 200
                and health_during_wait.get("code") == 200
                and perm_reply.get("code") == 200
                and len(once_tool_end) == 1
                and once_tool_end[0].get("isError") is False
                and len(once_done) == 1
                and os.path.exists(once_path),
                (st_once, health_during_wait, perm_reply, once_tool_end, once_done),
            )

            # 2. deny blocks execution
            with LOCK:
                SCENARIO["mode"] = "openai_write_once"
                SCENARIO["target_file"] = "denied.txt"
            def on_deny(ev_name, data):
                if ev_name == "permission-request":
                    m17_req("POST", f"/api/sessions/{m17_sid}/permission", {
                        "requestId": data.get("requestId", ""),
                        "decision": "deny",
                    })
            st_deny, evs_deny = m17_stream_events(m17_sid, "write denied", on_deny)
            deny_tool_end = [d for (e, d) in evs_deny if e == "tool-end"]
            check(
                "deny blocks write_file and emits isError:true",
                st_deny == 200
                and len(deny_tool_end) == 1
                and deny_tool_end[0].get("isError") is True
                and not os.path.exists(os.path.join(m17_ws, "denied.txt")),
                (st_deny, deny_tool_end),
            )

            # 3. allow_session remembers approval across turns in same Session
            with LOCK:
                SCENARIO["mode"] = "openai_write_once"
                SCENARIO["target_file"] = "sess1.txt"
            def on_allow_session(ev_name, data):
                if ev_name == "permission-request":
                    m17_req("POST", f"/api/sessions/{m17_sid}/permission", {
                        "requestId": data.get("requestId", ""),
                        "decision": "allow_session",
                    })
            st_s1, evs_s1 = m17_stream_events(m17_sid, "write sess1", on_allow_session)
            check(
                "allow_session approves first write_file",
                st_s1 == 200 and os.path.exists(os.path.join(m17_ws, "sess1.txt")),
                (st_s1, evs_s1),
            )

            with LOCK:
                SCENARIO["mode"] = "openai_write_once"
                SCENARIO["target_file"] = "sess2.txt"
            st_s2, evs_s2 = m17_stream_events(m17_sid, "write sess2")
            s2_perms = [d for (e, d) in evs_s2 if e == "permission-request"]
            s2_tool_end = [d for (e, d) in evs_s2 if e == "tool-end"]
            check(
                "allow_session allows second write_file without prompting again",
                st_s2 == 200
                and len(s2_perms) == 0
                and len(s2_tool_end) == 1
                and s2_tool_end[0].get("isError") is False
                and os.path.exists(os.path.join(m17_ws, "sess2.txt")),
                (st_s2, s2_perms, s2_tool_end),
            )

            # 4. POST /api/sessions/:id/cancel aborts a stalled turn cleanly
            with LOCK:
                SCENARIO["mode"] = "slow_stream"
            cancel_reply = {}
            def on_cancel_trigger(ev_name, data):
                if ev_name == "text-delta" and "waiting" in str(data.get("delta", "")):
                    cc, cb = m17_req("POST", f"/api/sessions/{m17_sid}/cancel", {})
                    cancel_reply["code"] = cc
                    cancel_reply["body"] = cb
            t_start = time.time()
            st_can, evs_can = m17_stream_events(m17_sid, "stall now", on_cancel_trigger)
            elapsed = time.time() - t_start
            can_done = [d for (e, d) in evs_can if e == "done"]
            check(
                "POST /cancel aborts stalled turn cleanly with finishReason:cancelled",
                st_can == 200
                and cancel_reply.get("code") == 200
                and '"cancelled":true' in cancel_reply.get("body", "")
                and len(can_done) == 1
                and can_done[0].get("finishReason") == "cancelled"
                and elapsed < 4.0,
                (st_can, cancel_reply, can_done, elapsed),
            )
        finally:
            m17_proc.terminate()
            try:
                m17_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                m17_proc.kill()
                m17_proc.wait(timeout=5)
    finally:
        shutil.rmtree(m17_root, ignore_errors=True)

    # --- Milestone 18: git + apply_patch tools & Workspace Inspector API ---
    m18_root = tempfile.mkdtemp(prefix="milo-blood-m18-")
    try:
        m18_ws = os.path.join(m18_root, "ws")
        m18_sessions = os.path.join(m18_root, "sessions")
        m18_home = os.path.join(m18_root, "home")
        os.makedirs(m18_ws, exist_ok=True)
        os.makedirs(os.path.join(m18_ws, "sub"), exist_ok=True)
        os.makedirs(m18_sessions, exist_ok=True)
        os.makedirs(m18_home, exist_ok=True)

        with open(os.path.join(m18_ws, "AGENTS.md"), "w", encoding="utf-8") as f:
            f.write("# Workspace Rules\nBe concise.\n")
        with open(os.path.join(m18_ws, "note.txt"), "w", encoding="utf-8") as f:
            f.write("line1\nold\n")
        with open(os.path.join(m18_ws, "sub", "hello.txt"), "w", encoding="utf-8") as f:
            f.write("hello inspector\n")

        subprocess.run(["git", "init", "-b", "main"], cwd=m18_ws, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=m18_ws, check=True)
        subprocess.run(["git", "config", "user.name", "Test User"], cwd=m18_ws, check=True)
        subprocess.run(["git", "add", "AGENTS.md", "note.txt", "sub/hello.txt"], cwd=m18_ws, check=True)
        subprocess.run(["git", "commit", "-m", "initial commit"], cwd=m18_ws, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as _s:
            _s.bind(("127.0.0.1", 0))
            m18_port = _s.getsockname()[1]
        m18_env = os.environ.copy()
        m18_env.update({
            "MILO_HOME": m18_home,
            "MILO_NATIVE_PROVIDER": "openai",
            "MILO_NATIVE_BASE_URL": base_url,
            "MILO_NATIVE_MODEL": "mock-model",
            "MILO_NATIVE_API_KEY": "sk-test",
            "MILO_NATIVE_TOOLS": "all",
            "MILO_NATIVE_ROOT": m18_ws,
            "MILO_NATIVE_SESSIONS_DIR": m18_sessions,
        })
        m18_proc = subprocess.Popen(
            [BIN, "serve", "--port", str(m18_port), "--yolo"],
            env=m18_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            import urllib.request, urllib.error
            m18_base = f"http://127.0.0.1:{m18_port}"
            def m18_req(method, path, payload=None):
                data = json.dumps(payload).encode("utf-8") if payload is not None else None
                headers = {"Content-Type": "application/json"} if payload is not None else {}
                req = urllib.request.Request(m18_base + path, data=data, headers=headers, method=method)
                try:
                    with urllib.request.urlopen(req, timeout=10) as r:
                        return r.status, r.read().decode("utf-8")
                except urllib.error.HTTPError as e:
                    return e.code, e.read().decode("utf-8")

            m18_ready = m18_proc.stdout.readline()
            check("M18 serve startup line", "listening on" in m18_ready, m18_ready)

            # /api/status exposes hasRoot & root
            st, body = m18_req("GET", "/api/status")
            st_data = json.loads(body)
            check("M18 /api/status includes hasRoot=true and git/apply_patch", st == 200 and st_data.get("hasRoot") is True and "git" in st_data.get("tools", []) and "apply_patch" in st_data.get("tools", []), body)

            # /api/workspace/tree
            st, body = m18_req("GET", "/api/workspace/tree")
            tree_data = json.loads(body)
            names = [e.get("name") for e in tree_data.get("entries", [])]
            check("M18 GET /api/workspace/tree lists root entries", st == 200 and "AGENTS.md" in names and "sub" in names, body)

            # /api/workspace/tree traversal rejected with 400
            st, body = m18_req("GET", "/api/workspace/tree?path=..")
            check("M18 GET /api/workspace/tree rejects .. with 400", st == 400, (st, body))

            # /api/workspace/file
            st, body = m18_req("GET", "/api/workspace/file?path=sub%2Fhello.txt")
            file_data = json.loads(body)
            check("M18 GET /api/workspace/file returns file content", st == 200 and "hello inspector" in file_data.get("content", ""), body)

            # /api/workspace/file traversal rejected with 400
            st, body = m18_req("GET", "/api/workspace/file?path=..%2Fetc%2Fpasswd")
            check("M18 GET /api/workspace/file rejects traversal with 400", st == 400, (st, body))

            # /api/workspace/rules
            st, body = m18_req("GET", "/api/workspace/rules")
            rules_data = json.loads(body)
            check("M18 GET /api/workspace/rules returns AGENTS.md", st == 200 and rules_data.get("found") is True and rules_data.get("file") == "AGENTS.md" and "Be concise." in rules_data.get("content", ""), body)

            # Live apply_patch + git tool execution in a Session turn
            st, body = m18_req("POST", "/api/sessions", {"title": "M18"})
            m18_sid = json.loads(body)["session"]["id"]
            with LOCK:
                SCENARIO["mode"] = "openai_m18_tools"
            st, body = m18_req("POST", f"/api/sessions/{m18_sid}/message", {"prompt": "patch and diff"})
            check("M18 apply_patch + git turn succeeds", st == 200 and "m18 done" in body, (st, body[:300]))
            with open(os.path.join(m18_ws, "note.txt"), "r", encoding="utf-8") as f:
                patched_note = f.read()
            check("M18 apply_patch updated note.txt", "patched" in patched_note and "old" not in patched_note, patched_note)
            check("M18 apply_patch created created.txt", os.path.exists(os.path.join(m18_ws, "created.txt")), "missing created.txt")

            # /api/workspace/diff now reflects the patched change
            st, body = m18_req("GET", "/api/workspace/diff")
            diff_data = json.loads(body)
            check("M18 GET /api/workspace/diff returns repo, branch, status, diff", st == 200 and diff_data.get("isRepo") is True and diff_data.get("branch") == "main" and "+patched" in diff_data.get("diff", ""), body)

            # M19: write a tiny 2x3 PNG fixture and test fetch_url, view_image, and sandbox settings
            tiny_png = bytes([
                0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
                0x00, 0x00, 0x00, 0x0D,
                0x49, 0x48, 0x44, 0x52,
                0x00, 0x00, 0x00, 0x02,
                0x00, 0x00, 0x00, 0x03,
            ])
            with open(os.path.join(m18_ws, "tiny.png"), "wb") as f:
                f.write(tiny_png)

            st, body = m18_req("GET", "/api/settings")
            set_data = json.loads(body)
            tool_names = [t.get("name") for t in set_data.get("tools", {}).get("items", [])]
            check("M19 GET /api/settings includes web tools and sandbox", st == 200 and "fetch_url" in tool_names and "web_search" in tool_names and "view_image" in tool_names and set_data.get("tools", {}).get("sandbox") == "off", body[:400])

            st, body = m18_req("POST", "/api/settings", {"sandbox": "workspace"})
            sb_data = json.loads(body)
            check("M19 POST /api/settings enables workspace sandbox", st == 200 and sb_data.get("tools", {}).get("sandbox") == "workspace", body[:400])

            st, body = m18_req("POST", "/api/settings", {"sandbox": "bogus"})
            check("M19 POST /api/settings rejects unknown sandbox mode", st == 400, (st, body[:200]))

            st, body = m18_req("POST", "/api/settings", {"sandbox": "off"})
            sb_off = json.loads(body)
            check("M19 POST /api/settings disables sandbox back to off", st == 200 and sb_off.get("tools", {}).get("sandbox") == "off", body[:400])

            st, body = m18_req("POST", "/api/sessions", {"title": "M19"})
            m19_sid = json.loads(body)["session"]["id"]
            with LOCK:
                SCENARIO["mode"] = "openai_m19_tools"
            st, body = m18_req("POST", f"/api/sessions/{m19_sid}/message", {"prompt": "fetch and view image"})
            check("M19 fetch_url + view_image turn succeeds", st == 200 and "Fixture Title" in body and "Hello & world" in body and "evil()" not in body and "Format: PNG" in body and "Dimensions: 2x3" in body, (st, body[:600]))

            # M20: Routines CRUD + run against loopback mock provider
            st, body = m18_req("POST", "/api/routines", {"name": "Daily digest", "schedule": "every 1h", "prompt": "Say hello from routine."})
            rtn_data = json.loads(body) if st in (200, 201) else {}
            rtn_id = rtn_data.get("routine", {}).get("id", "")
            check("M20 POST /api/routines creates routine", st == 201 and bool(rtn_id) and rtn_data["routine"]["enabled"] is True, (st, body[:400]))

            st, body = m18_req("GET", "/api/routines")
            rtn_list = json.loads(body).get("routines", []) if st == 200 else []
            check("M20 GET /api/routines lists created routine", st == 200 and any(r.get("id") == rtn_id for r in rtn_list), (st, body[:400]))

            st, body = m18_req("POST", f"/api/routines/{rtn_id}/toggle")
            toggled_rtn = json.loads(body).get("routine", {}) if st == 200 else {}
            check("M20 POST /api/routines/:id/toggle disables routine", st == 200 and toggled_rtn.get("enabled") is False, (st, body[:400]))

            with LOCK:
                SCENARIO["mode"] = "openai_ok"
            st, body = m18_req("POST", f"/api/routines/{rtn_id}/run")
            run_data = json.loads(body) if st == 200 else {}
            check("M20 POST /api/routines/:id/run executes and records status", st == 200 and run_data.get("ok") is True and run_data.get("routine", {}).get("lastStatus") == "ok" and bool(run_data.get("routine", {}).get("lastRunAt")), (st, body[:400]))

            st, body = m18_req("DELETE", f"/api/routines/{rtn_id}")
            check("M20 DELETE /api/routines/:id deletes routine", st == 200, (st, body[:200]))

            # M20: Task Lists CRUD
            st, body = m18_req("POST", "/api/task-lists", {"name": "Work"})
            lst_data = json.loads(body) if st in (200, 201) else {}
            lst_id = lst_data.get("list", {}).get("id", "")
            check("M20 POST /api/task-lists creates list", st == 201 and bool(lst_id), (st, body[:400]))

            st, body = m18_req("POST", f"/api/task-lists/{lst_id}/items", {"title": "Verify M20"})
            itm_data = json.loads(body) if st in (200, 201) else {}
            itm_id = itm_data.get("item", {}).get("id", "")
            check("M20 POST /api/task-lists/:id/items adds item", st == 201 and bool(itm_id) and itm_data["item"]["done"] is False, (st, body[:400]))

            st, body = m18_req("POST", f"/api/task-lists/{lst_id}/items/{itm_id}/toggle")
            toggled_itm = json.loads(body).get("item", {}) if st == 200 else {}
            check("M20 POST /api/task-lists/:id/items/:itemId/toggle toggles done", st == 200 and toggled_itm.get("done") is True, (st, body[:400]))

            st, body = m18_req("DELETE", f"/api/task-lists/{lst_id}/items/{itm_id}")
            check("M20 DELETE /api/task-lists/:id/items/:itemId deletes item", st == 200, (st, body[:200]))

            st, body = m18_req("DELETE", f"/api/task-lists/{lst_id}")
            check("M20 DELETE /api/task-lists/:id deletes list", st == 200, (st, body[:200]))

            # M20: Content-Type enforcement
            ct_req = urllib.request.Request(
                f"http://127.0.0.1:{m18_port}/api/routines",
                data=b"raw",
                method="POST",
                headers={"Content-Type": "text/plain"},
            )
            try:
                with urllib.request.urlopen(ct_req, timeout=10) as resp:
                    st, body = resp.status, resp.read().decode("utf-8", "replace")
            except urllib.error.HTTPError as e:
                st, body = e.code, e.read().decode("utf-8", "replace")
            check("M20 POST /api/routines rejects non-JSON Content-Type with 415", st == 415, (st, body[:200]))

            # M21: Analytics traces recorded automatically from POST /api/sessions/:id/message + DELETE clear
            st, body = m18_req("GET", "/api/analytics")
            an_data = json.loads(body) if st == 200 else {}
            check("M21 GET /api/analytics reports recorded turns", st == 200 and an_data.get("totalTurns", 0) >= 1 and len(an_data.get("byModel", [])) >= 1 and len(an_data.get("recent", [])) >= 1, (st, body[:400]))

            st, body = m18_req("POST", "/api/analytics", {})
            an_post = json.loads(body) if st == 200 else {}
            check("M21 POST /api/analytics returns 200 AnalyticsReport",
                  st == 200 and isinstance(an_post.get("events"), list) and "models" in an_post,
                  (st, body[:200]))
            st, body = m18_req("PUT", "/api/analytics", {})
            check("M21 PUT /api/analytics returns 405 Method Not Allowed", st == 405, (st, body[:200]))

            st, body = m18_req("OPTIONS", "/api/analytics")
            check("M21 OPTIONS /api/analytics returns 204", st == 204, (st, body[:200]))

            st, body = m18_req("DELETE", "/api/analytics")
            check("M21 DELETE /api/analytics clears traces", st == 200 and json.loads(body).get("ok") is True, (st, body[:200]))

            st, body = m18_req("GET", "/api/analytics")
            an_cleared = json.loads(body) if st == 200 else {}
            check("M21 GET /api/analytics reports zero turns after clear", st == 200 and an_cleared.get("totalTurns") == 0 and len(an_cleared.get("recent", [])) == 0, (st, body[:400]))

            # M22: Gateways API token save/remove + non-leakage + CLI --help
            st, body = m18_req("POST", "/api/gateways/token", {"gateway": "telegram", "token": "tg-live-secret-999"})
            check("M22 POST /api/gateways/token saves telegram token", st == 200 and json.loads(body).get("configured") is True and "tg-live-secret-999" not in body, (st, body[:200]))

            st, body = m18_req("GET", "/api/settings")
            gw_set = json.loads(body).get("gateways", {}) if st == 200 else {}
            check("M22 GET /api/settings reports telegram configured without leaking token", st == 200 and gw_set.get("telegram", {}).get("configured") is True and gw_set.get("discord", {}).get("configured") is False and "tg-live-secret-999" not in body, (st, body[:400]))

            st, body = m18_req("POST", "/api/gateways/remove", {"gateway": "telegram"})
            check("M22 POST /api/gateways/remove removes telegram token", st == 200 and json.loads(body).get("configured") is False and json.loads(body).get("removed") is True, (st, body[:200]))

            st, body = m18_req("GET", "/api/settings")
            gw_set_after = json.loads(body).get("gateways", {}) if st == 200 else {}
            check("M22 GET /api/settings reports telegram not configured after remove", st == 200 and gw_set_after.get("telegram", {}).get("configured") is False, (st, body[:400]))

            gw_help = subprocess.run([BIN, "gateway", "--help"], capture_output=True, text=True, timeout=10)
            check("M22 milo-blood gateway --help exits 0", gw_help.returncode == 0 and "telegram|discord" in gw_help.stdout, (gw_help.returncode, gw_help.stdout[:200]))

            # M23: Native Google Gmail/Drive API + local labels + non-leakage
            import base64 as _b64
            google_hits = []
            class MockGoogleHandler(http.server.BaseHTTPRequestHandler):
                def log_message(self, format, *args):
                    return
                def _send_json(self, code, obj):
                    raw = json.dumps(obj).encode("utf-8")
                    self.send_response(code)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                def do_GET(self):
                    google_hits.append(("GET", self.path))
                    if self.path.startswith("/gmail/v1/users/me/messages?"):
                        self._send_json(200, {"messages": [{"id": "gm1", "threadId": "gt1"}]})
                    elif self.path.startswith("/gmail/v1/users/me/messages/gm1"):
                        body_b64 = _b64.urlsafe_b64encode(b"Hello from mock Gmail").decode("ascii").rstrip("=")
                        self._send_json(200, {
                            "id": "gm1",
                            "threadId": "gt1",
                            "snippet": "Hello from mock",
                            "labelIds": ["INBOX", "UNREAD"],
                            "payload": {
                                "headers": [
                                    {"name": "From", "value": "Ana <ana@example.com>"},
                                    {"name": "Subject", "value": "Mock Subject"},
                                    {"name": "Date", "value": "Mon, 1 Jan 2026"},
                                ],
                                "mimeType": "text/plain",
                                "body": {"data": body_b64},
                            },
                        })
                    else:
                        self._send_json(404, {"error": {"message": "not found"}})
                def do_POST(self):
                    length = int(self.headers.get("Content-Length", "0"))
                    _ = self.rfile.read(length)
                    google_hits.append(("POST", self.path))
                    if self.path == "/gmail/v1/users/me/messages/gm1/trash":
                        self._send_json(200, {"id": "gm1", "labelIds": ["TRASH"]})
                    elif self.path == "/gmail/v1/users/me/drafts":
                        self._send_json(200, {"id": "dr1", "message": {"id": "dm1"}})
                    else:
                        self._send_json(404, {"error": {"message": "not found"}})

            g_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockGoogleHandler)
            g_port = g_srv.server_address[1]
            g_thread = threading.Thread(target=g_srv.serve_forever, daemon=True)
            g_thread.start()
            m23_home = tempfile.mkdtemp(prefix="milo-blood-m23-")
            try:
                m23_auth = os.path.join(m23_home, "auth.json")
                with open(m23_auth, "w", encoding="utf-8") as af:
                    json.dump({
                        "google": {
                            "email": "m23@example.com",
                            "access": "none",
                            "accessToken": "M23_SECRET_ACCESS",
                            "refreshToken": "M23_SECRET_REFRESH",
                            "clientSecret": "M23_SECRET_CLIENT",
                            "expiresAt": 9999999999999,
                        }
                    }, af)
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as _ms:
                    _ms.bind(("127.0.0.1", 0))
                    m23_port = _ms.getsockname()[1]
                m23_sessions = os.path.join(m23_home, "sessions")
                os.makedirs(m23_sessions, exist_ok=True)
                m23_env = os.environ.copy()
                m23_env.update({
                    "MILO_HOME": m23_home,
                    "MILO_GOOGLE_API_BASE": f"http://127.0.0.1:{g_port}",
                    "MILO_NATIVE_PROVIDER": "openai",
                    "MILO_NATIVE_MODEL": "gpt-test",
                    "MILO_NATIVE_BASE_URL": f"http://127.0.0.1:{port}",
                    "MILO_NATIVE_API_KEY": "test-key",
                    "MILO_NATIVE_SESSIONS_DIR": m23_sessions,
                })
                m23_proc = subprocess.Popen(
                    [BIN, "serve", "--port", str(m23_port), "--yolo"],
                    env=m23_env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                try:
                    m23_base = f"http://127.0.0.1:{m23_port}"
                    for _ in range(50):
                        try:
                            with urllib.request.urlopen(f"{m23_base}/api/email/status", timeout=2) as _r:
                                if _r.status == 200:
                                    break
                        except Exception:
                            time.sleep(0.1)
                    def m23_req(method, path, payload=None):
                        data = json.dumps(payload).encode("utf-8") if payload is not None else None
                        headers = {"Content-Type": "application/json"} if payload is not None else {}
                        req = urllib.request.Request(f"{m23_base}{path}", data=data, headers=headers, method=method)
                        try:
                            with urllib.request.urlopen(req, timeout=10) as resp:
                                return resp.status, resp.read().decode("utf-8")
                        except urllib.error.HTTPError as e:
                            return e.code, e.read().decode("utf-8")

                    st, body = m23_req("GET", "/api/email/status")
                    est = json.loads(body) if st == 200 else {}
                    check("M23 GET /api/email/status connected without leaking tokens",
                          st == 200 and est.get("connected") is True and est.get("email") == "m23@example.com"
                          and est.get("access") == "none" and est.get("canModify") is False
                          and "M23_SECRET_ACCESS" not in body and "M23_SECRET_REFRESH" not in body and "M23_SECRET_CLIENT" not in body,
                          (st, body[:300]))

                    st, body = m23_req("GET", "/api/settings")
                    check("M23 GET /api/settings includes redacted google status",
                          st == 200 and json.loads(body).get("google", {}).get("connected") is True
                          and "M23_SECRET_ACCESS" not in body and "M23_SECRET_REFRESH" not in body,
                          (st, body[:300]))

                    st, body = m23_req("GET", "/api/email/messages?q=is:unread&limit=5")
                    em_list = json.loads(body) if st == 200 else {}
                    check("M23 GET /api/email/messages returns mock messages",
                          st == 200 and len(em_list.get("messages", [])) == 1 and em_list["messages"][0].get("id") == "gm1",
                          (st, body[:300]))

                    st, body = m23_req("GET", "/api/email/messages/gm1")
                    em_one = json.loads(body) if st == 200 else {}
                    check("M23 GET /api/email/messages/:id returns decoded body",
                          st == 200 and em_one.get("body") == "Hello from mock Gmail" and em_one.get("subject") == "Mock Subject",
                          (st, body[:300]))

                    st, body = m23_req("POST", "/api/email/modify", {"id": "gm1", "op": "trash"})
                    check("M23 POST /api/email/modify denied when access=none",
                          st == 403 and "Tidy up" in body,
                          (st, body[:300]))

                    # Upgrade grant to compose and test trash + draft
                    with open(m23_auth, "w", encoding="utf-8") as af:
                        json.dump({
                            "google": {
                                "email": "m23@example.com",
                                "access": "compose",
                                "accessToken": "M23_SECRET_ACCESS",
                                "refreshToken": "M23_SECRET_REFRESH",
                                "clientSecret": "M23_SECRET_CLIENT",
                                "expiresAt": 9999999999999,
                            }
                        }, af)

                    st, body = m23_req("POST", "/api/email/modify", {"id": "gm1", "op": "trash"})
                    check("M23 POST /api/email/modify trash succeeds with compose grant",
                          st == 200 and json.loads(body).get("ok") is True and ("POST", "/gmail/v1/users/me/messages/gm1/trash") in google_hits,
                          (st, body[:300], google_hits))

                    st, body = m23_req("POST", "/api/email/draft", {"to": "ana@example.com", "subject": "Draft Hi", "body": "Draft body"})
                    check("M23 POST /api/email/draft succeeds with compose grant",
                          st == 200 and json.loads(body).get("ok") is True and ("POST", "/gmail/v1/users/me/drafts") in google_hits,
                          (st, body[:300], google_hits))

                    # Local mail labels CRUD
                    st, body = m23_req("POST", "/api/email/labels", {"name": "Receipts", "color": "sage"})
                    check("M23 POST /api/email/labels creates local label",
                          st == 201 and len(json.loads(body).get("labels", [])) == 1,
                          (st, body[:300]))

                    st, body = m23_req("GET", "/api/email/labels")
                    check("M23 GET /api/email/labels lists created label",
                          st == 200 and len(json.loads(body).get("labels", [])) == 1,
                          (st, body[:300]))

                    lbl_id = json.loads(body)["labels"][0]["id"]
                    st, body = m23_req("DELETE", f"/api/email/labels/{lbl_id}")
                    check("M23 DELETE /api/email/labels/:id deletes label",
                          st == 200 and len(json.loads(body).get("labels", [])) == 0,
                          (st, body[:300]))
                finally:
                    m23_proc.terminate()
                    try:
                        m23_proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        m23_proc.kill()
                        m23_proc.wait(timeout=5)
            finally:
                g_srv.shutdown()
                g_srv.server_close()
                shutil.rmtree(m23_home, ignore_errors=True)

            # M24: Native Browser CDP, Crew CRUD, Settings, and GenUI Web UI
            m24_home = tempfile.mkdtemp(prefix="milo-m24-home-")
            cdp_hits = []

            class MockCdpHandler(http.server.BaseHTTPRequestHandler):
                def log_message(self, format, *args):
                    pass

                def do_GET(self):
                    cdp_hits.append(self.path)
                    if self.path == "/json/version":
                        payload = json.dumps({
                            "Browser": "MockChrome/125.0",
                            "Protocol-Version": "1.3",
                        }).encode("utf-8")
                    elif self.path == "/json/list":
                        payload = json.dumps([
                            {"id": "tab-1", "type": "page", "title": "Milo Test Page", "url": "https://example.com"}
                        ]).encode("utf-8")
                    else:
                        self.send_response(404)
                        self.end_headers()
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)

            cdp_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockCdpHandler)
            cdp_port = cdp_srv.server_address[1]
            cdp_thread = threading.Thread(target=cdp_srv.serve_forever, daemon=True)
            cdp_thread.start()
            try:
                with socket.socket() as _ms24:
                    _ms24.bind(("127.0.0.1", 0))
                    m24_port = _ms24.getsockname()[1]
                m24_sessions = os.path.join(m24_home, "sessions")
                os.makedirs(m24_sessions, exist_ok=True)
                m24_env = os.environ.copy()
                m24_env.update({
                    "MILO_HOME": m24_home,
                    "MILO_BROWSER_CDP_URL": f"http://127.0.0.1:{cdp_port}",
                    "MILO_NATIVE_TOOLS": "browser,computer,crew",
                    "MILO_NATIVE_PROVIDER": "openai",
                    "MILO_NATIVE_MODEL": "gpt-test",
                    "MILO_NATIVE_BASE_URL": f"http://127.0.0.1:{port}",
                    "MILO_NATIVE_API_KEY": "test-key",
                    "MILO_NATIVE_SESSIONS_DIR": m24_sessions,
                })
                m24_proc = subprocess.Popen(
                    [BIN, "serve", "--port", str(m24_port), "--yolo"],
                    env=m24_env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                try:
                    m24_base = f"http://127.0.0.1:{m24_port}"
                    for _ in range(50):
                        try:
                            with urllib.request.urlopen(f"{m24_base}/api/browser/status", timeout=2) as _r:
                                if _r.status == 200:
                                    break
                        except Exception:
                            time.sleep(0.1)

                    def m24_req(method, path, payload=None):
                        hdrs = {}
                        data = None
                        if payload is not None:
                            hdrs["Content-Type"] = "application/json"
                            data = json.dumps(payload).encode("utf-8")
                        req = urllib.request.Request(f"{m24_base}{path}", data=data, headers=hdrs, method=method)
                        try:
                            with urllib.request.urlopen(req, timeout=5) as resp:
                                return resp.status, resp.read().decode("utf-8")
                        except urllib.error.HTTPError as e:
                            return e.code, e.read().decode("utf-8")

                    st, body = m24_req("GET", "/api/browser/status")
                    b_data = json.loads(body) if st == 200 else {}
                    check("M24 GET /api/browser/status connects to mock CDP",
                          st == 200 and b_data.get("connected") is True and "MockChrome/125.0" in b_data.get("summary", ""),
                          (st, body[:300], cdp_hits))

                    st, body = m24_req("GET", "/api/crew")
                    check("M24 GET /api/crew starts empty",
                          st == 200 and json.loads(body).get("bots") == [],
                          (st, body[:300]))

                    st, body = m24_req("POST", "/api/crew", {
                        "name": "Reviewer",
                        "handle": "reviewer",
                        "role": "Checks patches",
                        "model": "gpt-test",
                        "instructions": "Be thorough.",
                    })
                    c_data = json.loads(body) if st == 201 else {}
                    bot_id = c_data.get("bot", {}).get("id", "")
                    check("M24 POST /api/crew creates bot",
                          st == 201 and c_data.get("ok") is True and c_data.get("bot", {}).get("handle") == "reviewer" and bool(bot_id),
                          (st, body[:300]))

                    st, body = m24_req("GET", "/api/settings")
                    s_data = json.loads(body) if st == 200 else {}
                    tool_names = [it.get("name") for it in s_data.get("tools", {}).get("items", [])]
                    check("M24 GET /api/settings includes crewCount and new tools",
                          st == 200 and s_data.get("crewCount") == 1 and "browser_status" in tool_names and "computer_status" in tool_names and "crew" in tool_names,
                          (st, s_data.get("crewCount"), tool_names))

                    st, body = m24_req("DELETE", f"/api/crew/{bot_id}")
                    check("M24 DELETE /api/crew/:id deletes bot",
                          st == 200 and json.loads(body).get("ok") is True and json.loads(body).get("deleted") == bot_id,
                          (st, body[:300]))

                    st, body = m24_req("GET", "/api/crew")
                    check("M24 GET /api/crew empty after delete",
                          st == 200 and json.loads(body).get("bots") == [],
                          (st, body[:300]))

                    st, html = m24_req("GET", "/")
                    check("M24 Web UI serves #crewView and safe genui renderer",
                          st == 200 and 'id="crewView"' in html and 'id="crewNavBtn"' in html and "renderGenuiBlock" in html,
                          (st, len(html)))
                finally:
                    m24_proc.terminate()
                    try:
                        m24_proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        m24_proc.kill()
                        m24_proc.wait(timeout=5)
            finally:
                cdp_srv.shutdown()
                cdp_srv.server_close()
                shutil.rmtree(m24_home, ignore_errors=True)
        finally:
            m18_proc.terminate()
            try:
                m18_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                m18_proc.kill()
                m18_proc.wait(timeout=5)
    finally:
        shutil.rmtree(m18_root, ignore_errors=True)

    # --- M25: Device Pairing, Authenticated LAN Bind, TLS Transport Status & Service Installer ---
    m25_home = tempfile.mkdtemp(prefix="milo-m25-home-")
    m25_xdg = tempfile.mkdtemp(prefix="milo-m25-xdg-")
    try:
        # 1. serve --allow-lan without token/devices must refuse to start
        m25_refuse = subprocess.run(
            [BIN, "serve", "--allow-lan", "--port", "0"],
            env={
                "PATH": os.environ.get("PATH", ""),
                "HOME": m25_home,
                "MILO_HOME": m25_home,
                "MILO_NATIVE_PROVIDER": "openai",
                "MILO_NATIVE_BASE_URL": base_url,
                "MILO_NATIVE_MODEL": "gpt-test",
                "MILO_NATIVE_API_KEY": "sk-test-m25",
            },
            capture_output=True,
            text=True,
            timeout=10,
        )
        check("M25 serve --allow-lan without auth exits non-zero",
              m25_refuse.returncode != 0 and "MILO_WEB_TOKEN" in (m25_refuse.stderr + m25_refuse.stdout),
              (m25_refuse.returncode, m25_refuse.stderr[:200], m25_refuse.stdout[:200]))

        # 2. service install / status / uninstall with isolated XDG_CONFIG_HOME
        m25_svc_env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": m25_home,
            "XDG_CONFIG_HOME": m25_xdg,
            "MILO_HOME": m25_home,
        }
        m25_inst = subprocess.run(
            [BIN, "service", "install", "--port", "3847", "--cwd", os.path.dirname(BIN), "--no-systemctl"],
            env=m25_svc_env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        unit_file = os.path.join(m25_xdg, "systemd", "user", "milo-blood.service")
        unit_text = open(unit_file, "r", encoding="utf-8").read() if os.path.exists(unit_file) else ""
        check("M25 service install writes milo-blood.service",
              m25_inst.returncode == 0 and os.path.exists(unit_file) and "ExecStart=" in unit_text and "--port 3847" in unit_text,
              (m25_inst.returncode, m25_inst.stderr, unit_text[:200]))

        m25_uninst = subprocess.run(
            [BIN, "service", "uninstall", "--no-systemctl"],
            env=m25_svc_env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        check("M25 service uninstall removes milo-blood.service",
              m25_uninst.returncode == 0 and not os.path.exists(unit_file),
              (m25_uninst.returncode, m25_uninst.stderr))

        # 3. Live server pairing flow + MILO_WEB_TOKEN auth gate
        m25_token = "m25-static-bearer-secret"
        m25_env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": m25_home,
            "MILO_HOME": m25_home,
            "MILO_WEB_TOKEN": m25_token,
            "MILO_NATIVE_PROVIDER": "openai",
            "MILO_NATIVE_BASE_URL": base_url,
            "MILO_NATIVE_MODEL": "gpt-test",
            "MILO_NATIVE_API_KEY": "sk-test-m25",
        }
        m25_proc = subprocess.Popen(
            [BIN, "serve", "--port", "0"],
            env=m25_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            m25_line = m25_proc.stdout.readline().strip()
            assert "http://127.0.0.1:" in m25_line, f"M25 server did not announce port: {m25_line!r}"
            m25_port = int(m25_line.rsplit(":", 1)[1].strip())

            def m25_req(method, path, payload=None, bearer=None):
                headers = {}
                data = None
                if payload is not None:
                    data = json.dumps(payload).encode("utf-8")
                    headers["Content-Type"] = "application/json"
                if bearer:
                    headers["Authorization"] = f"Bearer {bearer}"
                req = urllib.request.Request(f"http://127.0.0.1:{m25_port}{path}", data=data, method=method, headers=headers)
                try:
                    with urllib.request.urlopen(req, timeout=10) as resp:
                        return resp.status, resp.read().decode("utf-8", errors="replace")
                except urllib.error.HTTPError as e:
                    return e.code, e.read().decode("utf-8", errors="replace")

            st, body = m25_req("GET", "/api/health")
            check("M25 GET /api/health remains public with MILO_WEB_TOKEN set",
                  st == 200 and json.loads(body).get("ok") is True,
                  (st, body[:200]))

            st, body = m25_req("GET", "/api/settings")
            check("M25 unauthenticated GET /api/settings returns 401",
                  st == 401,
                  (st, body[:200]))

            st, body = m25_req("GET", "/api/settings", bearer=m25_token)
            s25 = json.loads(body) if st == 200 else {}
            check("M25 authenticated GET /api/settings returns web and transport status",
                  st == 200 and s25.get("web", {}).get("authRequired") is True and s25.get("transport", {}).get("https") == "curl-stdin-fallback",
                  (st, s25.get("web"), s25.get("transport")))

            st, body = m25_req("POST", "/api/pair/start", bearer=m25_token)
            p_start = json.loads(body) if st == 200 else {}
            pair_code = p_start.get("code", "")
            check("M25 POST /api/pair/start returns 6-digit code",
                  st == 200 and p_start.get("ok") is True and len(pair_code) == 6 and pair_code.isdigit(),
                  (st, body[:200]))

            wrong_code = "000000" if pair_code != "000000" else "111111"
            st, body = m25_req("POST", "/api/pair/claim", {"code": wrong_code, "name": "Bad", "platform": "test"})
            check("M25 POST /api/pair/claim rejects wrong code with 401",
                  st == 401,
                  (st, body[:200]))

            st, body = m25_req("POST", "/api/pair/claim", {"code": pair_code, "name": "Pixel", "platform": "android"})
            p_claim = json.loads(body) if st == 200 else {}
            dev_id = p_claim.get("device", {}).get("id", "")
            dev_tok = p_claim.get("token", "")
            check("M25 POST /api/pair/claim redeems valid code and returns device token",
                  st == 200 and p_claim.get("ok") is True and bool(dev_id) and bool(dev_tok),
                  (st, body[:200]))

            st, body = m25_req("GET", "/api/devices", bearer=dev_tok)
            devs = json.loads(body).get("devices", []) if st == 200 else []
            check("M25 GET /api/devices lists device without tokenHash using paired token",
                  st == 200 and len(devs) == 1 and devs[0].get("id") == dev_id and "tokenHash" not in body and dev_tok not in body,
                  (st, body[:200]))

            st, body = m25_req("DELETE", f"/api/devices/{dev_id}", bearer=m25_token)
            check("M25 DELETE /api/devices/:id revokes device",
                  st == 200 and json.loads(body).get("ok") is True and json.loads(body).get("revoked") == dev_id,
                  (st, body[:200]))

            st, body = m25_req("GET", "/api/devices", bearer=dev_tok)
            check("M25 revoked device token returns 401",
                  st == 401,
                  (st, body[:200]))

            st, body = m25_req("GET", "/browser/frames")
            check("M25 GET /browser/frames returns 401 Unauthorized without auth",
                  st == 401 and json.loads(body).get("error") == "Unauthorized.",
                  (st, body[:200]))

            st, body = m25_req("GET", f"/browser/frames?t={m25_token}")
            bf_err = json.loads(body).get("error", "") if st == 409 else ""
            check("M25 GET /browser/frames returns 409 Conflict JSON when no browser is running",
                  st == 409 and bool(bf_err),
                  (st, body[:200]))

            # M26: iOS-compatible /pair/claim + native RFC 6455 WebSocket /ws + Protocol v21
            import base64
            import hashlib
            import socket
            import struct

            st, body = m25_req("POST", "/api/pair/start", bearer=m25_token)
            p26_start = json.loads(body) if st == 200 else {}
            p26_code = p26_start.get("code", "")
            check("M26 POST /api/pair/start returns code for iOS claim",
                  st == 200 and len(p26_code) == 6,
                  (st, body[:200]))

            st, body = m25_req("POST", "/pair/claim", {"code": p26_code, "name": "iPhone", "platform": "ios"})
            p26 = json.loads(body) if st == 200 else {}
            ios_tok = p26.get("token", "")
            check("M26 POST /pair/claim returns iOS PairedDevice fields and protocolVersion 21",
                  st == 200
                  and p26.get("ok") is True
                  and bool(p26.get("deviceId"))
                  and bool(ios_tok)
                  and p26.get("name") == "iPhone"
                  and p26.get("protocolVersion") == 21
                  and p26.get("device", {}).get("id") == p26.get("deviceId"),
                  (st, body[:240]))

            def ws_encode_masked(text):
                payload = text.encode("utf-8")
                mask = b"\x37\xfa\x21\x3d"
                header = bytearray([0x81])
                n = len(payload)
                if n < 126:
                    header.append(0x80 | n)
                else:
                    header.append(0x80 | 126)
                    header.extend(struct.pack("!H", n))
                header.extend(mask)
                masked = bytes(payload[i] ^ mask[i % 4] for i in range(n))
                return bytes(header) + masked

            def ws_read_exact(sock, n):
                buf = bytearray()
                while len(buf) < n:
                    chunk = sock.recv(n - len(buf))
                    if not chunk:
                        raise EOFError("socket closed")
                    buf.extend(chunk)
                return bytes(buf)

            def ws_read_frame(sock):
                b0, b1 = ws_read_exact(sock, 2)
                opcode = b0 & 0x0F
                length = b1 & 0x7F
                if length == 126:
                    length = struct.unpack("!H", ws_read_exact(sock, 2))[0]
                elif length == 127:
                    length = struct.unpack("!Q", ws_read_exact(sock, 8))[0]
                payload = ws_read_exact(sock, length) if length else b""
                return opcode, payload

            def ws_open(token, ws_key="dGhlIHNhbXBsZSBub25jZQ=="):
                sock = socket.create_connection(("127.0.0.1", m25_port), timeout=5)
                req = (
                    f"GET /ws?t={token} HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{m25_port}\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Key: {ws_key}\r\n"
                    "Sec-WebSocket-Version: 13\r\n\r\n"
                )
                sock.sendall(req.encode("ascii"))
                resp = bytearray()
                while b"\r\n\r\n" not in resp:
                    chunk = sock.recv(4096)
                    if not chunk:
                        break
                    resp.extend(chunk)
                head, _, _ = bytes(resp).partition(b"\r\n\r\n")
                return sock, head.decode("utf-8", errors="replace")

            # Bad token rejected with 401
            bad_sock, bad_head = ws_open("wrong-token")
            bad_sock.close()
            check("M26 GET /ws rejects invalid token with 401",
                  "401 Unauthorized" in bad_head,
                  bad_head[:160])

            # Valid upgrade + hello v10 refusal
            skew_sock, skew_head = ws_open(ios_tok)
            expected_accept = base64.b64encode(
                hashlib.sha1(("dGhlIHNhbXBsZSBub25jZQ==258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
            ).decode("ascii")
            check("M26 GET /ws upgrades with 101 and exact RFC 6455 Sec-WebSocket-Accept",
                  "101 Switching Protocols" in skew_head and f"Sec-WebSocket-Accept: {expected_accept}" in skew_head,
                  skew_head[:240])
            skew_sock.sendall(ws_encode_masked(json.dumps({"type": "hello", "version": 10, "chatId": "skew-chat"})))
            op, payload = ws_read_frame(skew_sock)
            skew_msg = json.loads(payload.decode("utf-8")) if op == 1 else {}
            skew_sock.close()
            check("M26 /ws rejects protocol version skew with error frame",
                  op == 1 and skew_msg.get("type") == "error" and "speaks protocol 10" in skew_msg.get("message", "") and "speaks 21" in skew_msg.get("message", ""),
                  (op, payload[:200]))

            # Valid hello v21 -> ready -> send -> send-result + turn-start + text-delta + turn-end
            with LOCK:
                SCENARIO["mode"] = "openai_ok"
            ws_sock, ws_head = ws_open(ios_tok)
            ws_sock.sendall(ws_encode_masked(json.dumps({"type": "hello", "version": 21, "chatId": "m26-ios-chat"})))
            op, payload = ws_read_frame(ws_sock)
            ready = json.loads(payload.decode("utf-8")) if op == 1 else {}
            check("M26 /ws hello v21 returns ready frame with required Wire.swift fields",
                  op == 1
                  and ready.get("type") == "ready"
                  and ready.get("version") == 21
                  and isinstance(ready.get("sessionId"), str)
                  and bool(ready.get("sessionId"))
                  and isinstance(ready.get("messages"), list)
                  and isinstance(ready.get("thinking"), str)
                  and isinstance(ready.get("provider"), str)
                  and isinstance(ready.get("providerName"), str)
                  and isinstance(ready.get("model"), str),
                  (op, payload[:240]))

            # While WebSocket is open and idle, HTTP requests must still succeed quickly (< 2s)
            t_nb_start = time.monotonic()
            st_health, body_health = m25_req("GET", "/api/health")
            dt_health = time.monotonic() - t_nb_start
            check("M26 GET /api/health returns 200 within 2s while /ws is open and idle",
                  st_health == 200 and dt_health < 2.0,
                  (st_health, dt_health, body_health[:160]))

            t_ui_start = time.monotonic()
            st_ui, body_ui = m25_req("GET", "/")
            dt_ui = time.monotonic() - t_ui_start
            check("M26 GET / returns 200 within 2s while /ws is open and idle",
                  st_ui == 200 and dt_ui < 2.0,
                  (st_ui, dt_ui, body_ui[:160]))

            ws_sock.sendall(ws_encode_masked(json.dumps({"type": "send", "text": "hello ws", "requestId": "req-m26"})))
            got_frames = []
            for _ in range(12):
                op, payload = ws_read_frame(ws_sock)
                if op == 1:
                    fobj = json.loads(payload.decode("utf-8"))
                    got_frames.append(fobj)
                    if fobj.get("type") == "turn-end":
                        break
            ws_sock.close()
            ftypes = [f.get("type") for f in got_frames]
            sr_ok = any(f.get("type") == "send-result" and f.get("requestId") == "req-m26" and f.get("ok") is True for f in got_frames)
            has_ts = "turn-start" in ftypes
            has_delta = any(f.get("type") == "event" and f.get("event", {}).get("type") == "text-delta" for f in got_frames)
            has_te = any(f.get("type") == "turn-end" and f.get("status") == "done" for f in got_frames)
            check("M26 /ws send streams send-result, turn-start, text-delta, and turn-end",
                  sr_ok and has_ts and has_delta and has_te,
                  got_frames)

            # Multi-client WebSocket regression test:
            # 1. Open client #1 (hello v21 -> ready) and keep it open.
            ws_c1, ws_c1_head = ws_open(ios_tok)
            check("WS multi-client #1 upgrades with 101",
                  "101 Switching Protocols" in ws_c1_head,
                  ws_c1_head[:200])
            ws_c1.sendall(ws_encode_masked(json.dumps({"type": "hello", "version": 21, "chatId": "ws-multi-c1"})))
            op1, p1 = ws_read_frame(ws_c1)
            r1 = json.loads(p1.decode("utf-8")) if op1 == 1 else {}
            check("WS multi-client #1 hello v21 returns ready with runtime=blood",
                  op1 == 1 and r1.get("type") == "ready" and r1.get("runtime") == "blood",
                  (op1, p1[:240]))

            # 2. While client #1 stays open, open client #2 and assert 101 + ready (not 503!).
            ws_c2, ws_c2_head = ws_open(ios_tok)
            check("WS multi-client #2 upgrades with 101 (not 503) while #1 stays open",
                  "101 Switching Protocols" in ws_c2_head and "503" not in ws_c2_head,
                  ws_c2_head[:200])
            ws_c2.sendall(ws_encode_masked(json.dumps({"type": "hello", "version": 21, "chatId": "ws-multi-c2"})))
            op2, p2 = ws_read_frame(ws_c2)
            r2 = json.loads(p2.decode("utf-8")) if op2 == 1 else {}
            check("WS multi-client #2 hello v21 returns ready with runtime=blood",
                  op2 == 1 and r2.get("type") == "ready" and r2.get("runtime") == "blood",
                  (op2, p2[:240]))

            # 3. While BOTH WS clients are open, verify GET /api/health returns 200 within < 2s.
            t_mc_start = time.monotonic()
            st_mc, body_mc = m25_req("GET", "/api/health")
            dt_mc = time.monotonic() - t_mc_start
            check("WS multi-client GET /api/health returns 200 within 2s with 2 open WS clients",
                  st_mc == 200 and dt_mc < 2.0,
                  (st_mc, dt_mc, body_mc[:160]))

            # 4. Send a turn on client #2 and verify send-result, turn-start, text-delta, turn-end.
            with LOCK:
                SCENARIO["mode"] = "openai_ok"
            ws_c2.sendall(ws_encode_masked(json.dumps({"type": "send", "text": "hello from client 2", "requestId": "req-mc2"})))
            c2_frames = []
            for _ in range(12):
                op, payload = ws_read_frame(ws_c2)
                if op == 1:
                    fobj = json.loads(payload.decode("utf-8"))
                    c2_frames.append(fobj)
                    if fobj.get("type") == "turn-end":
                        break
            c2_types = [f.get("type") for f in c2_frames]
            c2_sr_ok = any(f.get("type") == "send-result" and f.get("requestId") == "req-mc2" and f.get("ok") is True for f in c2_frames)
            c2_has_ts = "turn-start" in c2_types
            c2_has_delta = any(f.get("type") == "event" and f.get("event", {}).get("type") == "text-delta" for f in c2_frames)
            c2_has_te = any(f.get("type") == "turn-end" and f.get("status") == "done" for f in c2_frames)
            check("WS multi-client #2 send streams send-result, turn-start, text-delta, and turn-end",
                  c2_sr_ok and c2_has_ts and c2_has_delta and c2_has_te,
                  c2_frames)
            ws_c2.close()
            ws_c1.close()
        finally:
            m25_proc.terminate()
            try:
                m25_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                m25_proc.kill()
                m25_proc.wait(timeout=5)
    finally:
        shutil.rmtree(m25_home, ignore_errors=True)
        shutil.rmtree(m25_xdg, ignore_errors=True)

    # --- M27: CLI Subcommand Parity ---
    m27_home = tempfile.mkdtemp(prefix="milo-blood-m27-")
    try:
        m27_env = {**os.environ, "MILO_HOME": m27_home}
        def run_m27(*cli_args):
            return subprocess.run(
                [BIN, *cli_args],
                env=m27_env,
                text=True,
                capture_output=True,
                timeout=10,
            )

        for sh, marker in [("bash", "_milo_blood_completions"), ("zsh", "#compdef milo-blood"), ("fish", "complete -c milo-blood")]:
            r = run_m27("completions", sh)
            check(f"M27 completions {sh} succeeds", r.returncode == 0 and marker in r.stdout, (r.returncode, r.stdout, r.stderr))

        r_bad_sh = run_m27("completions", "invalid")
        check("M27 completions invalid exits non-zero",
              r_bad_sh.returncode != 0 and "Valid shells: bash, zsh, fish." in r_bad_sh.stderr,
              (r_bad_sh.returncode, r_bad_sh.stderr))

        with open(os.path.join(m27_home, "config.yml"), "w", encoding="utf-8") as f:
            f.write('{"provider":"openai","model":"initial-m27"}\n')
        r_mod_get = run_m27("model")
        check("M27 model reads active provider and model",
              r_mod_get.returncode == 0 and "openai" in r_mod_get.stdout and "initial-m27" in r_mod_get.stdout,
              (r_mod_get.returncode, r_mod_get.stdout, r_mod_get.stderr))
        r_mod_set = run_m27("model", "updated-m27")
        check("M27 model sets new model",
              r_mod_set.returncode == 0 and "updated-m27" in r_mod_set.stdout,
              (r_mod_set.returncode, r_mod_set.stdout, r_mod_set.stderr))
        r_mod_check = run_m27("model")
        check("M27 model persists new model",
              r_mod_check.returncode == 0 and "updated-m27" in r_mod_check.stdout,
              (r_mod_check.returncode, r_mod_check.stdout, r_mod_check.stderr))

        for cmd_args, expected in [
            (("history", "list"), "No saved Sessions."),
            (("skills", "list"), "No installed skills."),
            (("routines", "list"), "No routines configured."),
            (("mcp", "list"), "No MCP servers configured."),
            (("chatgpt", "status"), "Status: not signed in"),
            (("accounts", "list"), "* openai"),
            (("google", "status"), "Status: not connected"),
            (("projects", "list"), "No saved projects."),
            (("log",), "No log file found."),
            (("update", "--help"), "milo-blood update --check"),
            (("web", "--port", "7718"), "http://127.0.0.1:7718/"),
        ]:
            rc = run_m27(*cmd_args)
            check(f"M27 {' '.join(cmd_args)}",
                  rc.returncode == 0 and expected in rc.stdout,
                  (rc.returncode, rc.stdout, rc.stderr))
    finally:
        shutil.rmtree(m27_home, ignore_errors=True)

    # --- iOS RPC API Compatibility ---
    ios_home = tempfile.mkdtemp(prefix="milo-blood-ios-rpc-")
    ios_xdg = tempfile.mkdtemp(prefix="milo-blood-ios-xdg-")
    try:
        with open(os.path.join(ios_home, "config.yml"), "w", encoding="utf-8") as f:
            f.write(
                f"provider: openai\n"
                f"model: ios-test-model\n"
                f"providers:\n"
                f"  openai:\n"
                f"    baseURL: {base_url}\n"
                f"    wire: openai\n"
                f"    keyless: true\n"
            )
        # Seed a Node v3 ISO-date session directly in $MILO_HOME/sessions plus a bindings/ subdir
        ios_sessions_dir = os.path.join(ios_home, "sessions")
        os.makedirs(os.path.join(ios_sessions_dir, "bindings"), exist_ok=True)
        with open(os.path.join(ios_sessions_dir, "amber-owl-42.json"), "w", encoding="utf-8") as f:
            json.dump({
                "id": "amber-owl-42",
                "title": "Legacy Node Session",
                "createdAt": "2025-02-01T12:00:00.000Z",
                "updatedAt": "2025-02-01T12:05:00Z",
                "version": 3,
                "scope": {"channel": "cli"},
                "attachments": [],
                "messages": [
                    {"role": "user", "content": "Hello from Node"},
                    {"role": "assistant", "content": [{"type": "text", "text": "Hi from Milo"}]},
                ],
            }, f)
        with open(os.path.join(ios_home, "auth.json"), "w", encoding="utf-8") as f:
            json.dump({
                "providers": {"openrouter": "sk-or-super-secret-9876"},
                "search": {"exa": "exa-secret-key-4321"},
                "audio": {"groq": "gsk-audio-secret-5555"},
            }, f)
        ios_env = {**os.environ, "MILO_HOME": ios_home, "XDG_CONFIG_HOME": ios_xdg}
        ios_proc = subprocess.Popen(
            [BIN, "serve", "--host", "127.0.0.1", "--port", "0"],
            env=ios_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            ready_line = ios_proc.stdout.readline().strip()
            ios_port = int(ready_line.rsplit(":", 1)[-1])
            import http.client

            def ios_req(method, path, body=None, headers=None):
                conn = http.client.HTTPConnection("127.0.0.1", ios_port, timeout=5)
                hdrs = {"Content-Type": "application/json"}
                if headers:
                    hdrs.update(headers)
                payload = json.dumps(body) if body is not None else None
                conn.request(method, path, body=payload, headers=hdrs)
                resp = conn.getresponse()
                raw = resp.read().decode("utf-8", errors="replace")
                conn.close()
                return resp.status, raw

            ios_ua = {"User-Agent": "Milo/1 CFNetwork/1496 Darwin/23.5"}

            # POST /api/sessions with iOS User-Agent -> 200 OK JSON array
            st, raw = ios_req("POST", "/api/sessions", {}, ios_ua)
            check("iOS POST /api/sessions returns 200 array",
                  st == 200 and isinstance(json.loads(raw), list),
                  (st, raw[:200]))

            # POST /api/sessions without iOS User-Agent -> 201 Created REST object
            st, raw = ios_req("POST", "/api/sessions", {})
            check("REST POST /api/sessions still returns 201 Created",
                  st == 201 and "session" in json.loads(raw),
                  (st, raw[:200]))

            # iOS session lifecycle: new-session, rename, seen, peek, delete
            st, raw = ios_req("POST", "/api/new-session", {"title": "iOS Chat"}, ios_ua)
            new_obj = json.loads(raw)
            ios_sid = new_obj.get("id", "")
            check("iOS POST /api/new-session returns 200 with id",
                  st == 200 and bool(ios_sid),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/session-rename", {"id": ios_sid, "title": "Renamed iOS"}, ios_ua)
            check("iOS POST /api/session-rename returns 200 ok",
                  st == 200 and json.loads(raw).get("ok") is True,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/session-seen", {"id": ios_sid}, ios_ua)
            check("iOS POST /api/session-seen returns 200 ok",
                  st == 200 and json.loads(raw).get("ok") is True,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/resume-session", {"chatId": "ios-chat-1", "id": ios_sid}, ios_ua)
            check("iOS POST /api/resume-session returns 200 ok for existing session",
                  st == 200 and json.loads(raw).get("ok") is True and json.loads(raw).get("id") == ios_sid,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/resume-session", {"chatId": "ios-chat-2", "id": "missing-session-99"}, ios_ua)
            check("iOS POST /api/resume-session returns 404 for unknown session",
                  st == 404,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/session-peek", {"id": ios_sid}, ios_ua)
            check("iOS POST /api/session-peek returns 200 array",
                  st == 200 and isinstance(json.loads(raw), list),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/session-delete", {"id": ios_sid}, ios_ua)
            check("iOS POST /api/session-delete returns 200 ok",
                  st == 200 and json.loads(raw).get("ok") is True,
                  (st, raw[:200]))

            # Providers, models, set-model, set-effort, set-provider
            st, raw = ios_req("POST", "/api/providers", {}, ios_ua)
            prov_list = json.loads(raw) if st == 200 else []
            check("iOS POST /api/providers returns 200 array with configured and active flags",
                  st == 200
                  and isinstance(prov_list, list)
                  and len(prov_list) > 0
                  and all("id" in p and "name" in p and "configured" in p and "active" in p for p in prov_list)
                  and any(p.get("id") == "openrouter" and p.get("configured") is True for p in prov_list),
                  (st, raw[:300]))

            st, raw = ios_req("POST", "/api/models", {"provider": "openai"}, ios_ua)
            oai_models = json.loads(raw) if st == 200 else []
            check("iOS POST /api/models returns 200 non-empty ModelInfo array for openai",
                  st == 200
                  and isinstance(oai_models, list)
                  and len(oai_models) > 0
                  and all("id" in m and "name" in m and "label" in m for m in oai_models),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/models", {"provider": "chatgpt"}, ios_ua)
            cg_models = json.loads(raw) if st == 200 else []
            check("iOS POST /api/models returns 200 non-empty ModelInfo array for chatgpt",
                  st == 200
                  and isinstance(cg_models, list)
                  and len(cg_models) > 0
                  and any(m.get("id") == "gpt-5.4" for m in cg_models),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/set-model", {"model": "ios-next-model"}, ios_ua)
            check("iOS POST /api/set-model returns 200 ok",
                  st == 200 and json.loads(raw).get("ok") is True,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/set-effort", {"effort": "high"}, ios_ua)
            check("iOS POST /api/set-effort returns 200 ok",
                  st == 200 and json.loads(raw).get("ok") is True,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/set-provider", {"provider": "openai"}, ios_ua)
            sp_obj = json.loads(raw)
            check("iOS POST /api/set-provider returns 200 provider shape",
                  st == 200 and sp_obj.get("provider") == "openai" and "providerName" in sp_obj and "model" in sp_obj,
                  (st, raw[:200]))

            # Projects, crew (empty -> array), palette, set-palette, skills, memory, update-status
            st, raw = ios_req("POST", "/api/projects", {}, ios_ua)
            check("iOS POST /api/projects returns 200 array",
                  st == 200 and isinstance(json.loads(raw), list),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/crew", {}, ios_ua)
            check("iOS POST /api/crew empty body returns 200 array",
                  st == 200 and isinstance(json.loads(raw), list),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/palette", {}, ios_ua)
            pal = json.loads(raw)
            check("iOS POST /api/palette returns 200 palette state",
                  st == 200 and pal.get("palette") == "peach" and pal.get("sync") is False,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/set-palette", {"palette": "peach"}, ios_ua)
            check("iOS POST /api/set-palette returns 200 ok",
                  st == 200 and json.loads(raw).get("ok") is True,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/skills", {}, ios_ua)
            check("iOS POST /api/skills returns 200 array",
                  st == 200 and isinstance(json.loads(raw), list),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/memory", {}, ios_ua)
            mem_obj = json.loads(raw)
            check("iOS POST /api/memory returns 200 MemoryPage",
                  st == 200 and isinstance(mem_obj.get("notes"), list) and mem_obj.get("hasMore") is False,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/update-status", {}, ios_ua)
            upd_obj = json.loads(raw)
            check("iOS POST /api/update-status returns 200 UpdateOverview",
                  st == 200
                  and isinstance(upd_obj.get("installed"), dict)
                  and isinstance(upd_obj.get("service"), dict)
                  and upd_obj.get("canUpdate") is False
                  and upd_obj.get("active") is False,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/update-summary", {}, ios_ua)
            upd_sum = json.loads(raw)
            check("iOS POST /api/update-summary returns 200 UpdateBadgeSummary",
                  st == 200 and upd_sum.get("active") is False and upd_sum.get("incoming") == 0,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/routines", {}, ios_ua)
            rtn_arr = json.loads(raw) if st == 200 else None
            check("iOS POST /api/routines with {} returns 200 bare JSON array",
                  st == 200 and isinstance(rtn_arr, list),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/task-lists", {}, ios_ua)
            tl_arr = json.loads(raw) if st == 200 else None
            check("iOS POST /api/task-lists with {} returns 200 bare JSON array",
                  st == 200 and isinstance(tl_arr, list),
                  (st, raw[:200]))

            # Node v3 ISO-date session in $MILO_HOME/sessions is returned cleanly
            st, raw = ios_req("POST", "/api/sessions", {}, ios_ua)
            sess_list = json.loads(raw) if st == 200 else []
            check("iOS POST /api/sessions loads Node v3 ISO-date session and skips bindings/",
                  st == 200 and any(s.get("id") == "amber-owl-42" and s.get("title") == "Legacy Node Session" and s.get("createdAt") == 1738411200000 for s in sess_list),
                  (st, raw[:300]))

            # Settings overview + chatgpt-status + save/remove secret + save-config
            st, raw = ios_req("POST", "/api/overview", {}, ios_ua)
            ov = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/overview returns SettingsOverview without leaking secrets",
                  st == 200
                  and ov.get("auth", {}).get("providers", {}).get("openrouter", {}).get("set") is True
                  and ov.get("auth", {}).get("providers", {}).get("openrouter", {}).get("masked") == "sk-o...9876"
                  and ov.get("auth", {}).get("search", {}).get("exa", {}).get("set") is True
                  and ov.get("auth", {}).get("search", {}).get("exa", {}).get("masked") == "exa-...4321"
                  and ov.get("auth", {}).get("audio", {}).get("groq", {}).get("set") is True
                  and ov.get("auth", {}).get("audio", {}).get("groq", {}).get("masked") == "gsk-...5555"
                  and "sk-or-super-secret-9876" not in raw
                  and "exa-secret-key-4321" not in raw
                  and "gsk-audio-secret-5555" not in raw
                  and isinstance(ov.get("providerAccounts"), dict)
                  and "openrouter" in ov.get("providerAccounts", {})
                  and "chatgpt" in ov and "config" in ov and "live" in ov and "memoryStats" in ov,
                  (st, raw[:600]))

            st, raw = ios_req("POST", "/api/chatgpt-status", {}, ios_ua)
            cg = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/chatgpt-status returns chatgpt object",
                  st == 200 and "signedIn" in cg and isinstance(cg.get("accounts"), list),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/save-secret", {"group": "search", "id": "tavily", "value": "tvly-live-secret-1111"}, ios_ua)
            check("iOS POST /api/save-secret returns 200 ok",
                  st == 200 and json.loads(raw).get("ok") is True,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/overview", {}, ios_ua)
            ov2 = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/overview reflects saved secret masked",
                  st == 200 and ov2.get("auth", {}).get("search", {}).get("tavily", {}).get("masked") == "tvly...1111",
                  (st, ov2.get("auth", {}).get("search", {})))

            st, raw = ios_req("POST", "/api/remove-secret", {"group": "search", "id": "tavily"}, ios_ua)
            check("iOS POST /api/remove-secret returns 200 ok",
                  st == 200 and json.loads(raw).get("ok") is True,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/save-config", {"config": {"reasoningEffort": "medium"}}, ios_ua)
            check("iOS POST /api/save-config returns 200 ok",
                  st == 200 and json.loads(raw).get("ok") is True,
                  (st, raw[:200]))

            # Batch 1: rewind, fork, folder, export
            st, raw = ios_req("POST", "/api/new-session", {"chatId": "ios-b1-chat", "title": "Batch 1"}, ios_ua)
            b1_sid = json.loads(raw)["id"] if st == 200 else ""
            check("iOS Batch 1 created session", st == 200 and bool(b1_sid), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/session-folder", {"id": b1_sid, "path": "/tmp/demo-proj"}, ios_ua)
            check("iOS POST /api/session-folder sets folder", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/export", {"id": b1_sid, "format": "md", "download": True}, ios_ua)
            exp = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/export returns markdown",
                  st == 200 and exp.get("name") == f"{b1_sid}.md" and "# Batch 1" in exp.get("content", ""),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/rewind-session", {"chatId": "ios-b1-chat", "sessionId": b1_sid, "upToTurn": 0}, ios_ua)
            check("iOS POST /api/rewind-session returns 200", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/fork-session", {"chatId": "ios-b1-chat", "sessionId": b1_sid, "upToTurn": 0}, ios_ua)
            check("iOS POST /api/fork-session returns 200", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            # Batch 1: POST /upload + GET /attachment/:id + 404 checks for preview/panel/frames
            up_conn = http.client.HTTPConnection("127.0.0.1", ios_port, timeout=10)
            up_bytes = b"\x89PNG\r\n\x1a\nhello"
            up_conn.request("POST", "/upload", body=up_bytes, headers={
                "Content-Type": "image/png",
                "X-File-Name": "sample%20img.png",
            })
            up_resp = up_conn.getresponse()
            up_raw = up_resp.read().decode("utf-8", errors="replace")
            up_conn.close()
            upload_id = json.loads(up_raw).get("uploadId", "") if up_resp.status == 200 else ""
            check("iOS POST /upload stores raw binary", up_resp.status == 200 and bool(upload_id), (up_resp.status, up_raw[:200]))

            att_conn = http.client.HTTPConnection("127.0.0.1", ios_port, timeout=10)
            att_conn.request("GET", f"/attachment/{upload_id}")
            att_resp = att_conn.getresponse()
            att_data = att_resp.read()
            att_ct = att_resp.getheader("Content-Type", "")
            att_conn.close()
            check("iOS GET /attachment/:id returns uploaded bytes",
                  att_resp.status == 200 and att_data == up_bytes and att_ct == "image/png",
                  (att_resp.status, att_ct, len(att_data)))

            st_prev, _ = ios_req("GET", "/api/tool-preview/missing-id", None, ios_ua)
            check("iOS GET /api/tool-preview/:id returns 404 when missing", st_prev == 404, st_prev)

            shots_dir = os.path.join(ios_home, "screenshots")
            os.makedirs(shots_dir, exist_ok=True)
            shot_bytes = b"\x89PNG\r\n\x1a\nshot-fixture"
            with open(os.path.join(shots_dir, "shot-test.png"), "wb") as f:
                f.write(shot_bytes)
            shot_conn = http.client.HTTPConnection("127.0.0.1", ios_port, timeout=10)
            shot_conn.request("GET", "/attachment/shot-test.png?t=dummy")
            shot_resp = shot_conn.getresponse()
            shot_data = shot_resp.read()
            shot_ct = shot_resp.getheader("Content-Type", "")
            shot_conn.close()
            check("iOS GET /attachment/shot-test.png serves screenshot PNG bytes",
                  shot_resp.status == 200 and shot_data == shot_bytes and shot_ct == "image/png",
                  (shot_resp.status, shot_ct, len(shot_data)))

            prev_conn = http.client.HTTPConnection("127.0.0.1", ios_port, timeout=10)
            prev_conn.request("GET", "/api/tool-preview/shot-test.png")
            prev_resp = prev_conn.getresponse()
            prev_data = prev_resp.read()
            prev_ct = prev_resp.getheader("Content-Type", "")
            prev_conn.close()
            check("iOS GET /api/tool-preview/shot-test.png serves screenshot PNG bytes",
                  prev_resp.status == 200 and prev_data == shot_bytes and prev_ct == "image/png",
                  (prev_resp.status, prev_ct, len(prev_data)))

            pnl_conn = http.client.HTTPConnection("127.0.0.1", ios_port, timeout=10)
            pnl_conn.request("GET", "/panel/missing-panel")
            pnl_resp = pnl_conn.getresponse()
            pnl_resp.read()
            pnl_conn.close()
            check("iOS GET /panel/:id returns 404 when missing", pnl_resp.status == 404, pnl_resp.status)

            bf_conn = http.client.HTTPConnection("127.0.0.1", ios_port, timeout=10)
            bf_conn.request("GET", "/browser/frames")
            bf_resp = bf_conn.getresponse()
            bf_raw = bf_resp.read().decode("utf-8", errors="replace")
            bf_conn.close()
            check("iOS GET /browser/frames returns 401 Unauthorized without auth",
                  bf_resp.status == 401 and json.loads(bf_raw).get("error") == "Unauthorized.",
                  (bf_resp.status, bf_raw[:200]))

            # Batch 1: POST /api/analytics, analytics-turns, analytics-detail, session-traces
            st, raw = ios_req("POST", "/api/analytics", {"query": "", "event": "all", "days": 0, "offset": 0}, ios_ua)
            an = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/analytics returns AnalyticsReport",
                  st == 200 and isinstance(an.get("events"), list) and "models" in an and "total" in an,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/analytics-turns", {"query": "", "event": "all", "days": 0, "offset": 0}, ios_ua)
            ant = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/analytics-turns returns AnalyticsTurnsReport",
                  st == 200 and isinstance(ant.get("turns"), list) and "totalEvents" in ant,
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/analytics-detail", {"id": "missing"}, ios_ua)
            check("iOS POST /api/analytics-detail returns 404 when missing", st == 404, (st, raw[:200]))

            st, raw = ios_req("POST", "/api/session-traces", {"session": b1_sid}, ios_ua)
            strc = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/session-traces returns SessionTraceReport",
                  st == 200 and strc.get("session") == b1_sid and isinstance(strc.get("turns"), list),
                  (st, raw[:200]))

            # Batch 1: routines enable/update/runs/feed/remove + run-transcript/status
            st, raw = ios_req("POST", "/api/routines", {"name": "B1 Routine", "schedule": "every 1h", "prompt": "Ping"}, ios_ua)
            rtn_id = json.loads(raw).get("routine", {}).get("id", "") if st in (200, 201) else ""
            check("iOS Batch 1 created routine", st in (200, 201) and bool(rtn_id), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/routine-enable", {"id": rtn_id, "enabled": False}, ios_ua)
            check("iOS POST /api/routine-enable returns 200", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/routine-update", {"id": rtn_id, "name": "B1 Updated"}, ios_ua)
            check("iOS POST /api/routine-update returns 200", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/routine-runs", {"id": rtn_id, "offset": 0, "limit": 20}, ios_ua)
            check("iOS POST /api/routine-runs returns RoutineRuns",
                  st == 200 and "total" in json.loads(raw) and isinstance(json.loads(raw).get("runs"), list),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/run-transcript", {"id": "none"}, ios_ua)
            check("iOS POST /api/run-transcript returns 404 for missing run", st == 404, (st, raw[:200]))

            st, raw = ios_req("POST", "/api/run-status", {"id": "none"}, ios_ua)
            check("iOS POST /api/run-status returns 404 for missing run", st == 404, (st, raw[:200]))

            st, raw = ios_req("POST", "/api/routine-feed", {}, ios_ua)
            check("iOS POST /api/routine-feed returns list", st == 200 and isinstance(json.loads(raw), list), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/routine-remove", {"id": rtn_id}, ios_ua)
            check("iOS POST /api/routine-remove returns 200", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            # Batch 1: task-list-action create -> add -> complete -> delete
            st, raw = ios_req("POST", "/api/task-list-action", {"action": "create", "name": "B1 Tasks"}, ios_ua)
            tla = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/task-list-action creates list",
                  st == 200 and any(l.get("name") == "B1 Tasks" for l in tla.get("lists", [])),
                  (st, raw[:200]))

            st, raw = ios_req("POST", "/api/task-list-action", {"action": "add", "name": "B1 Tasks", "item": "Verify API"}, ios_ua)
            tla2 = json.loads(raw) if st == 200 else {}
            added_item_id = ""
            for l in tla2.get("lists", []):
                if l.get("name") == "B1 Tasks" and l.get("items"):
                    added_item_id = l["items"][0]["id"]
            check("iOS POST /api/task-list-action adds item", st == 200 and bool(added_item_id), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/task-list-action", {"action": "complete", "name": "B1 Tasks", "itemId": added_item_id}, ios_ua)
            tla3 = json.loads(raw) if st == 200 else {}
            is_done = any(
                it.get("id") == added_item_id and it.get("completed") is True
                for l in tla3.get("lists", [])
                for it in l.get("items", [])
            )
            check("iOS POST /api/task-list-action completes item", st == 200 and is_done, (st, raw[:200]))

            st, raw = ios_req("POST", "/api/task-list-action", {"action": "delete", "name": "B1 Tasks"}, ios_ua)
            check("iOS POST /api/task-list-action deletes list", st == 200, (st, raw[:200]))

            # Batch 2: Folders & Projects (9 endpoints)
            b2_repo = os.path.join(ios_home, "b2-repo")
            os.makedirs(b2_repo, exist_ok=True)
            with open(os.path.join(b2_repo, "README.md"), "w", encoding="utf-8") as fh:
                fh.write("alpha\nbeta\ngamma\n")
            with open(os.path.join(b2_repo, "AGENTS.md"), "w", encoding="utf-8") as fh:
                fh.write("# Demo Rules\nUse English.\n")

            st, raw = ios_req("POST", "/api/project-action", {"action": "add", "path": b2_repo, "name": "B2 Demo", "icon": "folder"}, ios_ua)
            pa_add = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/project-action add", st == 200 and any(p.get("id") == "b2-demo" for p in pa_add.get("projects", [])), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/browse-folders", {"path": ios_home}, ios_ua)
            bf = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/browse-folders", st == 200 and any(f.get("name") == "b2-repo" for f in bf.get("folders", [])), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/folder-create", {"parent": ios_home, "name": "b2-newdir"}, ios_ua)
            fc = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/folder-create", st == 200 and fc.get("name") == "b2-newdir", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/project-tree", {"id": "b2-demo"}, ios_ua)
            pt = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/project-tree", st == 200 and any(n.get("rel") == "README.md" for n in pt.get("nodes", [])), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/project-folder", {"id": "b2-demo", "parent": "", "name": "src"}, ios_ua)
            pf = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/project-folder", st == 200 and any(n.get("rel") == "src" for n in pf.get("nodes", [])), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/project-file", {"id": "b2-demo", "path": "README.md", "offset": 1, "limit": 2}, ios_ua)
            pfile = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/project-file", st == 200 and pfile.get("from") == 1 and pfile.get("next") == 3 and "alpha" in pfile.get("text", ""), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/project-rules", {"id": "b2-demo"}, ios_ua)
            pr = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/project-rules", st == 200 and pr.get("kind") == "present" and pr.get("file") == "AGENTS.md", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/project-diff", {"id": "b2-demo"}, ios_ua)
            pd = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/project-diff non-git", st == 200 and pd.get("source") == "none", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/project-action", {"action": "remove", "id": "b2-demo"}, ios_ua)
            check("iOS POST /api/project-action remove", st == 200, (st, raw[:200]))

            # Batch 2: Crew & Triggers (13 endpoints)
            st, raw = ios_req("POST", "/api/crew-options", {}, ios_ua)
            co = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/crew-options", st == 200 and isinstance(co.get("reasoningEfforts"), list) and isinstance(co.get("memoryModes"), list), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/crew-create", {"name": "Iris", "handle": "iris", "instructions": "Watch CI.", "avatar": {"shape": "gem", "eyes": "spark", "accessory": "crown", "palette": "sky"}}, ios_ua)
            cc = json.loads(raw) if st == 200 else {}
            iris_id = cc.get("id", "")
            check("iOS POST /api/crew-create", st == 200 and bool(iris_id) and cc.get("assignments") == [], (st, raw[:200]))

            st, raw = ios_req("POST", "/api/crew", {"includeArchived": True}, ios_ua)
            cl = json.loads(raw) if st == 200 else []
            check("iOS POST /api/crew includes assignments", st == 200 and any(b.get("id") == iris_id and b.get("assignments") == [] for b in cl), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/crew-update", {"id": iris_id, "instructions": "Updated CI watch."}, ios_ua)
            cu = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/crew-update", st == 200 and cu.get("instructions") == "Updated CI watch.", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/crew-rename", {"id": iris_id, "name": "Iris Prime"}, ios_ua)
            cr = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/crew-rename", st == 200 and cr.get("name") == "Iris Prime", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/crew-avatar", {"id": iris_id, "shape": "star", "palette": "mint"}, ios_ua)
            ca = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/crew-avatar", st == 200 and ca.get("avatar", {}).get("shape") == "star", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/crew-stop", {"id": iris_id}, ios_ua)
            check("iOS POST /api/crew-stop", st == 200 and json.loads(raw).get("requested") is True, (st, raw[:200]))

            st, raw = ios_req("POST", "/api/crew-guide", {"id": iris_id, "text": "Stay focused."}, ios_ua)
            check("iOS POST /api/crew-guide", st == 200 and json.loads(raw).get("queued") is True, (st, raw[:200]))

            st, raw = ios_req("POST", "/api/crew-keep", {"id": iris_id}, ios_ua)
            check("iOS POST /api/crew-keep", st == 200 and json.loads(raw).get("ephemeral") is False, (st, raw[:200]))

            trig_path = os.path.join(ios_home, "crew", "triggers.json")
            os.makedirs(os.path.dirname(trig_path), exist_ok=True)
            with open(trig_path, "w", encoding="utf-8") as fh:
                json.dump([{
                    "id": "b2-trg-1",
                    "botId": iris_id,
                    "name": "CI Hook",
                    "enabled": True,
                    "sourceKind": "webhook",
                    "sourcePath": "/hook",
                    "sourceAccount": "",
                    "prompt": "Check build",
                    "mode": "ask",
                    "silent": False,
                    "createdAt": 1000,
                    "lastFiredAt": None,
                    "consecutiveErrors": 0,
                    "lastError": "",
                    "autoPausedReason": "",
                    "runsJson": "[]",
                }], fh)

            st, raw = ios_req("POST", "/api/bot-triggers", {}, ios_ua)
            tl = json.loads(raw) if st == 200 else []
            check("iOS POST /api/bot-triggers", st == 200 and any(t.get("id") == "b2-trg-1" for t in tl), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/bot-trigger-control", {"id": "b2-trg-1", "action": "pause"}, ios_ua)
            tc = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/bot-trigger-control", st == 200 and tc.get("enabled") is False and tc.get("status") == "paused", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/bot-trigger-fire", {"id": "b2-trg-1"}, ios_ua)
            tf = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/bot-trigger-fire", st == 200 and tf.get("ok") is True and bool(tf.get("runId")), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/bot-trigger-remove", {"id": "b2-trg-1"}, ios_ua)
            check("iOS POST /api/bot-trigger-remove", st == 200 and json.loads(raw).get("ok") is True, (st, raw[:200]))

            st, raw = ios_req("POST", "/api/crew-remove", {"id": iris_id}, ios_ua)
            check("iOS POST /api/crew-remove", st == 200 and json.loads(raw).get("removed") is True, (st, raw[:200]))

            # Batch 3: Memory, Skills & MCP (8 endpoints)
            st, raw = ios_req("POST", "/api/memory-notes", {"query": "", "offset": 0}, ios_ua)
            mem_notes = (json.loads(raw) if st == 200 else {}).get("notes", [])
            if mem_notes:
                mid = mem_notes[0]["id"]
                st, raw = ios_req("POST", "/api/update-note", {"id": mid, "text": "Updated via Batch 3"}, ios_ua)
                check("iOS POST /api/update-note", st == 200 and raw.strip() == "{}", (st, raw[:200]))
                st, raw = ios_req("POST", "/api/forget-note", {"id": mid}, ios_ua)
                check("iOS POST /api/forget-note", st == 200 and raw.strip() == "{}", (st, raw[:200]))
            else:
                st, raw = ios_req("POST", "/api/update-note", {"id": "missing-id", "text": "x"}, ios_ua)
                check("iOS POST /api/update-note missing 404", st == 404, (st, raw[:200]))
                st, raw = ios_req("POST", "/api/forget-note", {"id": "missing-id"}, ios_ua)
                check("iOS POST /api/forget-note missing 404", st == 404, (st, raw[:200]))

            mcp_path = os.path.join(ios_home, "mcp.json")
            with open(mcp_path, "w", encoding="utf-8") as fh:
                json.dump({"servers": {"demo": {"command": "echo", "enabled": True}}}, fh)
            st, raw = ios_req("POST", "/api/mcp-reload", {}, ios_ua)
            mr = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/mcp-reload", st == 200 and isinstance(mr.get("servers"), list), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/mcp-toggle", {"name": "demo", "enabled": False}, ios_ua)
            mt = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/mcp-toggle", st == 200 and any(s.get("name") == "demo" and s.get("enabled") is False for s in mt.get("servers", [])), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/popular-skills", {}, ios_ua)
            check("iOS POST /api/popular-skills", st == 200 and isinstance(json.loads(raw), list), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/skill-detail", {"name": "nonexistent-skill"}, ios_ua)
            check("iOS POST /api/skill-detail 404", st == 404, (st, raw[:200]))

            # Batch 3: Settings & Setup (13 endpoints)
            st, raw = ios_req("POST", "/api/save-provider", {"name": "B3 Local", "baseURL": "http://127.0.0.1:1234/v1", "wire": "openai", "keyless": True}, ios_ua)
            check("iOS POST /api/save-provider", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/remove-provider", {"id": "b3-local"}, ios_ua)
            check("iOS POST /api/remove-provider", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/provider-account-add", {"providerId": "openai", "label": "CI", "apiKey": "sk-ci-12345"}, ios_ua)
            check("iOS POST /api/provider-account-add", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/provider-account-switch", {"providerId": "openai", "accountId": "ci-1"}, ios_ua)
            check("iOS POST /api/provider-account-switch", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/provider-account-remove", {"providerId": "openai", "accountId": "ci-1"}, ios_ua)
            check("iOS POST /api/provider-account-remove", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/chatgpt-login", {"mode": "device"}, ios_ua)
            check("iOS POST /api/chatgpt-login", st == 400 and "chatgpt login" in raw, (st, raw[:200]))

            st, raw = ios_req("POST", "/api/chatgpt-logout", {}, ios_ua)
            check("iOS POST /api/chatgpt-logout", st == 200 and raw.strip() == "{}", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/web-token", {}, ios_ua)
            wt = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/web-token", st == 200 and "token" in wt and "source" in wt, (st, raw[:200]))

            st, raw = ios_req("POST", "/api/computer-status", {}, ios_ua)
            cs = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/computer-status", st == 200 and "available" in cs and isinstance(cs.get("limitations"), list), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/browsers", {}, ios_ua)
            check("iOS POST /api/browsers", st == 200 and isinstance(json.loads(raw), list), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/profiles", {}, ios_ua)
            check("iOS POST /api/profiles", st == 200 and isinstance(json.loads(raw), list), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/job-start", {"kind": "setup-check"}, ios_ua)
            js = json.loads(raw) if st == 200 else {}
            job_id = js.get("jobId", "")
            check("iOS POST /api/job-start", st == 200 and bool(job_id), (st, raw[:200]))

            st, raw = ios_req("POST", "/api/job-status", {"id": job_id}, ios_ua)
            jst = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/job-status", st == 200 and jst.get("id") == job_id and jst.get("status") == "failed", (st, raw[:200]))

            # Batch 3: Updates (4 endpoints)
            st, raw = ios_req("POST", "/api/update-check", {}, ios_ua)
            uc = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/update-check", st == 200 and "upToDate" in uc and "incoming" in uc, (st, raw[:200]))

            st, raw = ios_req("POST", "/api/update-preferences", {"checkIntervalMinutes": 30}, ios_ua)
            up = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/update-preferences", st == 200 and up.get("checkIntervalMinutes") == 30 and up.get("summary", {}).get("checkIntervalMinutes") == 30, (st, raw[:200]))

            st, raw = ios_req("POST", "/api/update-start", {"force": False}, ios_ua)
            us = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/update-start", st == 200 and bool(us.get("id")) and us.get("run", {}).get("phase") == "failed", (st, raw[:200]))

            st, raw = ios_req("POST", "/api/update-rollback", {}, ios_ua)
            ur = json.loads(raw) if st == 200 else {}
            check("iOS POST /api/update-rollback", st == 200 and bool(ur.get("id")) and ur.get("run", {}).get("mode") == "rollback", (st, raw[:200]))
        finally:
            ios_proc.terminate()
            try:
                ios_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                ios_proc.kill()
                ios_proc.wait(timeout=5)
    finally:
        shutil.rmtree(ios_home, ignore_errors=True)
        shutil.rmtree(ios_xdg, ignore_errors=True)

finally:
    srv.shutdown()
    srv.server_close()

print(f"native integration tests: {PASS} passed, {FAIL} failed")
sys.exit(0 if FAIL == 0 else 1)
PY
