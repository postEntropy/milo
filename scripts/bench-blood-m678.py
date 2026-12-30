"""Paired benchmarks for Roadmap milestones 06 (config+prompt), 07 (sessions), and 08 (write/shell tools)."""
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
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
NODE = ROOT / 'dist/bin/cli.js'
BLOOD = ROOT / 'cli-blood/milo-blood'
ANSWER = 'Milo benchmark ready.'
TURN1_ANSWER = 'Turn one stored.'
TURN2_ANSWER = 'Turn two verified.'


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
        'providers:\n'
        '  bench:\n'
        f'    baseURL: http://127.0.0.1:{port}/v1\n'
        '    wire: openai\n'
        '    keyless: true\n'
    )
    (Path(home) / 'config.yml').write_text(cfg)


class Stage06Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        msgs = body.get('messages', [])
        has_system = any(m.get('role') == 'system' and str(m.get('content', '')).strip() for m in msgs)
        if not has_system:
            self.server.failure = 'Missing system prompt in config-driven run'
            self.send_error(400, 'Missing system prompt')
            return
        data = sse_chat({'content': ANSWER}) + sse_chat({}, 'stop') + b'data: [DONE]\n\n'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Stage07Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        msgs = body.get('messages', [])
        last = msgs[-1]['content']
        prompt = last if isinstance(last, str) else ''.join(p.get('text', '') for p in last)
        if 'Second turn' in prompt:
            if not any(m.get('role') == 'assistant' and TURN1_ANSWER in str(m.get('content', '')) for m in msgs[:-1]):
                self.server.failure = 'Turn 2 did not receive Turn 1 reply from persisted Session'
                self.send_error(400, 'Missing Session history')
                return
            reply = TURN2_ANSWER
        else:
            reply = TURN1_ANSWER
        data = sse_chat({'content': reply}) + sse_chat({}, 'stop') + b'data: [DONE]\n\n'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Stage08Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        msgs = body.get('messages', [])
        results = {m['tool_call_id']: m['content'] for m in msgs if m.get('role') == 'tool'}
        phase = self.server.phase
        self.server.phase += 1
        steps = [
            ('c1', 'write_file', {'path': 'draft.txt', 'content': 'alpha\nbeta\n'}),
            ('c2', 'edit_file', {'path': 'draft.txt', 'old_string': 'beta', 'new_string': 'GAMMA-91'}),
            ('c3', 'grep', {'pattern': 'GAMMA-91'}),
            ('c4', 'shell_command', {'command': 'cat draft.txt'}),
        ]
        if phase > 0:
            prev_id, prev_name, _ = steps[phase - 1]
            res = str(results.get(prev_id, ''))
            if not res:
                self.server.failure = f'Missing result for {prev_name} ({prev_id})'
                self.send_error(400, 'Missing tool result')
                return
            if prev_name in ('grep', 'shell_command') and 'GAMMA-91' not in res:
                self.server.failure = f'Expected GAMMA-91 in {prev_name} output, got: {res[:120]}'
                self.send_error(400, 'Unexpected tool output')
                return
        if phase < len(steps):
            cid, name, args = steps[phase]
            data = (
                sse_chat({'tool_calls': [{'index': 0, 'id': cid, 'type': 'function',
                                          'function': {'name': name, 'arguments': json.dumps(args)}}]})
                + sse_chat({}, 'tool_calls')
                + b'data: [DONE]\n\n'
            )
        else:
            data = sse_chat({'content': ANSWER}) + sse_chat({}, 'stop') + b'data: [DONE]\n\n'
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
                    if time.perf_counter() - start > 20:
                        raise TimeoutError(cmd)
                    peak = max(peak, tree_rss(p.pid))
                    if select.select([p.stdout], [], [], 0.005)[0]:
                        chunk = os.read(p.stdout.fileno(), 65536)
                        if not chunk:
                            break
                        first = first or time.perf_counter()
                        out.extend(chunk)
                p.wait(timeout=2)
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


def measure_stage06(variant, port):
    with tempfile.TemporaryDirectory() as home:
        write_config(home, port)
        env = dict(PATH=os.environ['PATH'], HOME=home, MILO_HOME=home, NO_COLOR='1')
        if variant == 'blood_config':
            env.update(MILO_NATIVE='1', MILO_BACKEND='/nonexistent/milo')
            cmd = [str(BLOOD), 'run', 'Reply briefly.']
        else:
            cmd = [str(NODE), 'run', 'Reply briefly.']
        return run_measured(cmd, home, env, ANSWER)


def measure_stage07(variant, port):
    with tempfile.TemporaryDirectory() as home:
        write_config(home, port)
        env = dict(PATH=os.environ['PATH'], HOME=home, MILO_HOME=home, NO_COLOR='1')
        exe = str(BLOOD) if variant == 'blood_session' else str(NODE)
        if variant == 'blood_session':
            env.update(MILO_NATIVE='1', MILO_BACKEND='/nonexistent/milo')
        m1 = run_measured([exe, 'run', 'First turn.'], home, env, TURN1_ANSWER)
        m2 = run_measured([exe, 'run', '--continue', 'Second turn.'], home, env, TURN2_ANSWER)
        return dict(
            first_ms=m2['first_ms'],
            wall_ms=m1['wall_ms'] + m2['wall_ms'],
            cpu_ms=m1['cpu_ms'] + m2['cpu_ms'],
            tree_rss_mib=max(m1['tree_rss_mib'], m2['tree_rss_mib']),
        )


def measure_stage08(variant, port, node_driver):
    with tempfile.TemporaryDirectory() as home:
        ws = Path(home) / 'workspace'
        ws.mkdir()
        env = dict(
            PATH=os.environ['PATH'],
            HOME=home,
            MILO_HOME=home,
            NO_COLOR='1',
            MILO_NATIVE_PROVIDER='openai',
            MILO_NATIVE_MODEL='fixture',
            MILO_NATIVE_BASE_URL=f'http://127.0.0.1:{port}/v1',
            MILO_NATIVE_API_KEY='fixture-key',
            MILO_NATIVE_ROOT=str(ws),
            MILO_NATIVE_TOOLS='all',
            MILO_BACKEND='/nonexistent/milo',
        )
        if variant == 'blood_write':
            cmd = [str(BLOOD), 'run', '--yolo', 'Write, edit, grep, and verify draft.txt.']
        else:
            cmd = [str(node_driver), 'run', '--yolo', 'Write, edit, grep, and verify draft.txt.']
        return run_measured(cmd, str(ws), env, ANSWER)


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()[:16]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stage', choices=('06', '07', '08'), required=True)
    parser.add_argument('--runs', type=int, default=10)
    args = parser.parse_args()

    node_driver = None
    if args.stage == '06':
        handler, variants, fn = Stage06Provider, ('node_config', 'blood_config'), lambda v, p: measure_stage06(v, p)
    elif args.stage == '07':
        handler, variants, fn = Stage07Provider, ('node_session', 'blood_session'), lambda v, p: measure_stage07(v, p)
    else:
        node_driver = ROOT / 'bench-results/write-agent-node.mjs'
        node_driver.parent.mkdir(exist_ok=True)
        subprocess.run([ROOT / 'node_modules/.bin/esbuild', 'scripts/bench-blood-write-agent.ts',
                        '--bundle', '--platform=node', '--packages=external', '--format=esm',
                        '--log-level=error', f'--outfile={node_driver}'], cwd=ROOT, check=True)
        node_driver.chmod(0o755)
        handler, variants, fn = Stage08Provider, ('node_write', 'blood_write'), lambda v, p: measure_stage08(v, p, node_driver)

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
