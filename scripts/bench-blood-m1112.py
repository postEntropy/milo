"""Paired benchmarks for Roadmap milestones 11 (memory remember+recall) and 12 (MCP stdio tool call)."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import resource
import select
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
NODE = ROOT / 'dist/bin/cli.js'
BLOOD = ROOT / 'cli-blood/milo-blood'
FACT = 'Preferred deployment region is sa-east-1.'
ANSWER_MEM = 'Memory verified.'
ANSWER_MCP = 'MCP verified.'

MOCK_MCP_SERVER = r'''
import json, sys

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    req_id = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        resp = {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "bench-mcp", "version": "1.0.0"},
            },
        }
    elif method == "tools/list":
        resp = {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "tools": [{
                    "name": "ping",
                    "description": "Return a deterministic pong payload.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {"label": {"type": "string"}},
                        "required": ["label"],
                    },
                }]
            },
        }
    elif method == "tools/call":
        args = msg.get("params", {}).get("arguments", {})
        resp = {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "content": [{"type": "text", "text": f"pong:{args.get('label', '')}"}],
                "isError": False,
            },
        }
    elif req_id is None:
        continue
    else:
        resp = {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": "Method not found"}}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
'''


def child_pids(pid):
    try:
        return [int(v) for v in Path(f'/proc/{pid}/task/{pid}/children').read_text().split()]
    except (FileNotFoundError, ProcessLookupError):
        return []


def tree_rss(pid):
    proc = Path('/proc') / str(pid)
    try:
        pages = int((proc / 'statm').read_text().split()[1])
        children = child_pids(pid)
    except (FileNotFoundError, ProcessLookupError):
        return 0
    return pages * os.sysconf('SC_PAGE_SIZE') + sum(tree_rss(child) for child in children)


def cpu():
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return usage.ru_utime + usage.ru_stime


def sse_chat(delta, stop=None):
    return b'data: ' + json.dumps({'choices': [{'index': 0, 'delta': delta, 'finish_reason': stop}]}).encode() + b'\n\n'


def write_config(home, port):
    cfg = (
        'provider: bench\n'
        'model: fixture\n'
        'memory:\n'
        '  derive: false\n'
        'sessions:\n'
        '  generateTitles: false\n'
        'providers:\n'
        '  bench:\n'
        f'    baseURL: http://127.0.0.1:{port}/v1\n'
        '    wire: openai\n'
        '    keyless: true\n'
    )
    (Path(home) / 'config.yml').write_text(cfg)


class Stage11Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        msgs = body.get('messages', [])
        tools = {t.get('function', t).get('name', ''): t.get('function', t).get('parameters', {}) for t in body.get('tools', [])}
        results = {m['tool_call_id']: m['content'] for m in msgs if m.get('role') == 'tool'}
        user_msgs = [str(m.get('content', '')) for m in msgs if m.get('role') == 'user']
        last_user = user_msgs[-1] if user_msgs else ''
        if 'preferred deployment region' in last_user.lower():
            all_text = '\n'.join(str(m.get('content', '')) for m in msgs)
            if 'sa-east-1' not in all_text:
                self.server.failure = 'Turn 2 request missing recalled fact (sa-east-1)'
                self.send_error(400, 'Missing recalled fact')
                return
            data = sse_chat({'content': ANSWER_MEM}) + sse_chat({}, 'stop') + b'data: [DONE]\n\n'
        elif 'mem_save' in results:
            if not results.get('mem_save'):
                self.server.failure = 'Missing remember tool result'
                self.send_error(400, 'Missing remember result')
                return
            data = sse_chat({'content': 'Saved.'}) + sse_chat({}, 'stop') + b'data: [DONE]\n\n'
        elif 'remember' in tools:
            props = tools.get('remember', {}).get('properties', {})
            args = {'facts': [FACT], 'category': 'preference'} if 'facts' in props else {'text': FACT, 'category': 'preference'}
            data = (
                sse_chat({'tool_calls': [{'index': 0, 'id': 'mem_save', 'type': 'function',
                                          'function': {'name': 'remember', 'arguments': json.dumps(args)}}]})
                + sse_chat({}, 'tool_calls')
                + b'data: [DONE]\n\n'
            )
        else:
            data = sse_chat({'content': 'ok'}) + sse_chat({}, 'stop') + b'data: [DONE]\n\n'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Stage12Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        msgs = body.get('messages', [])
        tools = [t.get('function', t).get('name', '') for t in body.get('tools', [])]
        mcp_tools = [name for name in tools if 'ping' in name]
        if not mcp_tools:
            self.server.failure = f'MCP ping tool not offered in tools: {tools}'
            self.send_error(400, 'Missing MCP tool')
            return
        mcp_name = mcp_tools[0]
        results = {m['tool_call_id']: m['content'] for m in msgs if m.get('role') == 'tool'}
        phase = self.server.phase
        self.server.phase += 1
        if phase == 0:
            data = (
                sse_chat({'tool_calls': [{'index': 0, 'id': 'mcp_1', 'type': 'function',
                                          'function': {'name': mcp_name, 'arguments': json.dumps({'label': 'blood-12'})}}]})
                + sse_chat({}, 'tool_calls')
                + b'data: [DONE]\n\n'
            )
        else:
            res = str(results.get('mcp_1', ''))
            if 'pong:blood-12' not in res:
                self.server.failure = f'Unexpected MCP tool result: {res[:160]}'
                self.send_error(400, 'Unexpected MCP result')
                return
            data = sse_chat({'content': ANSWER_MCP}) + sse_chat({}, 'stop') + b'data: [DONE]\n\n'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def run_measured(cmd, cwd, env, expected_out):
    with tempfile.TemporaryFile() as errors:
        out = bytearray()
        peak = 0
        first = None
        before = cpu()
        start = time.perf_counter()
        with subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=errors, start_new_session=True) as p:
            try:
                while True:
                    if time.perf_counter() - start > 25:
                        raise TimeoutError(cmd)
                    peak = max(peak, tree_rss(p.pid))
                    if select.select([p.stdout], [], [], 0.005)[0]:
                        chunk = os.read(p.stdout.fileno(), 65536)
                        if not chunk:
                            break
                        first = first or time.perf_counter()
                        out.extend(chunk)
                p.wait(timeout=3)
            except BaseException:
                if p.poll() is None:
                    os.killpg(p.pid, signal.SIGKILL)
                raise
        end = time.perf_counter()
        if p.returncode != 0 or expected_out not in out.decode():
            errors.seek(0)
            raise RuntimeError((cmd, p.returncode, out.decode(errors='replace'), errors.read().decode(errors='replace')[-1500:]))
        return dict(first_ms=(first - start) * 1000, wall_ms=(end - start) * 1000,
                    cpu_ms=(cpu() - before) * 1000, tree_rss_mib=peak / 2**20)


def measure_stage11(variant, port):
    with tempfile.TemporaryDirectory() as home:
        write_config(home, port)
        env = dict(PATH=os.environ['PATH'], HOME=home, MILO_HOME=home, NO_COLOR='1')
        exe = str(BLOOD) if variant == 'blood_memory' else str(NODE)
        if variant == 'blood_memory':
            env.update(MILO_NATIVE='1', MILO_BACKEND='/nonexistent/milo')
        m1 = run_measured([exe, 'run', 'Remember our deployment region.'], home, env, 'Saved.')
        m2 = run_measured([exe, 'run', 'What is our preferred deployment region?'], home, env, ANSWER_MEM)
        return dict(
            first_ms=m2['first_ms'],
            wall_ms=m1['wall_ms'] + m2['wall_ms'],
            cpu_ms=m1['cpu_ms'] + m2['cpu_ms'],
            tree_rss_mib=max(m1['tree_rss_mib'], m2['tree_rss_mib']),
        )


def measure_stage12(variant, port, node_driver):
    with tempfile.TemporaryDirectory() as home:
        write_config(home, port)
        srv = Path(home) / 'mock_mcp.py'
        srv.write_text(MOCK_MCP_SERVER)
        mcp_cfg = {
            'servers': {
                'bench': {
                    'command': sys.executable,
                    'args': [str(srv)],
                    'enabled': True,
                    'readOnly': ['ping'],
                    'timeoutMs': 10000,
                }
            }
        }
        (Path(home) / 'mcp.json').write_text(json.dumps(mcp_cfg))
        env = dict(
            PATH=os.environ['PATH'],
            HOME=home,
            MILO_HOME=home,
            NO_COLOR='1',
            MILO_NATIVE_BASE_URL=f'http://127.0.0.1:{port}/v1',
        )
        if variant == 'blood_mcp':
            env.update(MILO_NATIVE='1', MILO_BACKEND='/nonexistent/milo')
            cmd = [str(BLOOD), 'run', 'Call the MCP ping tool.']
        else:
            cmd = [str(node_driver), 'run', 'Call the MCP ping tool.']
        return run_measured(cmd, home, env, ANSWER_MCP)


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()[:16]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stage', choices=('11', '12'), required=True)
    parser.add_argument('--runs', type=int, default=10)
    args = parser.parse_args()

    if args.stage == '11':
        handler, variants, fn = Stage11Provider, ('node_memory', 'blood_memory'), lambda v, p: measure_stage11(v, p)
    else:
        node_driver = ROOT / 'bench-results/mcp-node.mjs'
        node_driver.parent.mkdir(exist_ok=True)
        subprocess.run([ROOT / 'node_modules/.bin/esbuild', 'scripts/bench-blood-mcp.ts',
                        '--bundle', '--platform=node', '--packages=external', '--format=esm',
                        '--log-level=error', f'--outfile={node_driver}'], cwd=ROOT, check=True)
        node_driver.chmod(0o755)
        handler, variants, fn = Stage12Provider, ('node_mcp', 'blood_mcp'), lambda v, p: measure_stage12(v, p, node_driver)

    samples = {v: [] for v in variants}
    with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for i in range(args.runs + 1):
                order = list(variants) if i % 2 == 0 else list(reversed(variants))
                for v in order:
                    server.failure = None
                    server.phase = 0
                    sample = fn(v, server.server_port)
                    if server.failure:
                        raise RuntimeError((v, server.failure))
                    if i > 0:
                        samples[v].append(sample)
        finally:
            server.shutdown()

    summary = {
        v: {k: round(statistics.median(s[k] for s in rows), 2) for k in rows[0]}
        for v, rows in samples.items()
    }
    print(json.dumps(summary, indent=2))
    out_dir = ROOT / 'bench-results'
    out_dir.mkdir(exist_ok=True)
    report = out_dir / f'stage{args.stage}-{time.time_ns()}.json'
    report.write_text(json.dumps({
        'scenario': f'stage-{args.stage}',
        'host': {'platform': platform.platform(), 'python': platform.python_version()},
        'binaries': {'blood_sha256': sha256(BLOOD), 'blood_bytes': BLOOD.stat().st_size},
        'samples': samples,
    }, indent=2))
    print(report)


if __name__ == '__main__':
    main()
