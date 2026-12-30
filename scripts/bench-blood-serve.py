"""Paired benchmark comparing Milo's Node web server (`milo web`) vs Blood API server (`milo-blood serve`)."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import signal
import statistics
import subprocess
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
NODE = ROOT / 'dist/bin/cli.js'
BLOOD = ROOT / 'cli-blood/milo-blood'


class MockProvider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers['Content-Length']))
        data = (
            b'data: {"choices":[{"index":0,"delta":{"content":"Hello from API."},"finish_reason":null}]}\n\n'
            b'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
            b'data: [DONE]\n\n'
        )
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def rss_mib(pid):
    try:
        pages = int(Path(f'/proc/{pid}/statm').read_text().split()[1])
        return pages * os.sysconf('SC_PAGE_SIZE') / 2**20
    except (FileNotFoundError, ProcessLookupError):
        return 0.0


def write_config(home, port):
    (Path(home) / 'config.yml').write_text(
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


def measure_node(prov_port):
    with tempfile.TemporaryDirectory() as home:
        write_config(home, prov_port)
        env = dict(PATH=os.environ['PATH'], HOME=home, MILO_HOME=home, NO_COLOR='1', MILO_WEB_TOKEN='bench-token')
        t0 = time.perf_counter()
        p = subprocess.Popen(
            [str(NODE), 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'],
            cwd=home, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            url = None
            while True:
                line = p.stderr.readline()
                if not line:
                    raise RuntimeError('Node web server exited before listening')
                m = re.search(r'http://127\.0\.0\.1:(\d+)', line)
                if m:
                    url = f'http://127.0.0.1:{m.group(1)}'
                    break
            ready_ms = (time.perf_counter() - t0) * 1000
            idle_mib = rss_mib(p.pid)

            health_times = []
            for _ in range(11):
                ts = time.perf_counter()
                req = urllib.request.Request(
                    f'{url}/api/overview',
                    data=b'{}',
                    headers={'Authorization': 'Bearer bench-token', 'Content-Type': 'application/json'},
                    method='POST',
                )
                with urllib.request.urlopen(req, timeout=5) as r:
                    assert r.status == 200
                    r.read()
                health_times.append((time.perf_counter() - ts) * 1000)

            warm_mib = rss_mib(p.pid)
            return dict(
                ready_ms=ready_ms,
                idle_mib=idle_mib,
                warm_idle_mib=warm_mib,
                first_ms=statistics.median(health_times[1:]),
            )
        finally:
            p.terminate()
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()


def measure_blood(prov_port):
    with tempfile.TemporaryDirectory() as home:
        write_config(home, prov_port)
        env = dict(PATH=os.environ['PATH'], HOME=home, MILO_HOME=home, NO_COLOR='1')
        t0 = time.perf_counter()
        p = subprocess.Popen(
            [str(BLOOD), 'serve', '--host', '127.0.0.1', '--port', '0'],
            cwd=home, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            line = p.stdout.readline()
            m = re.search(r'http://127\.0\.0\.1:(\d+)', line)
            if not m:
                raise RuntimeError(f'Blood server did not report listening URL: {line!r} {p.stderr.read()!r}')
            url = f'http://127.0.0.1:{m.group(1)}'
            ready_ms = (time.perf_counter() - t0) * 1000
            idle_mib = rss_mib(p.pid)

            health_times = []
            for _ in range(11):
                ts = time.perf_counter()
                with urllib.request.urlopen(f'{url}/api/status', timeout=5) as r:
                    assert r.status == 200 and json.loads(r.read())['provider'] == 'openai'
                health_times.append((time.perf_counter() - ts) * 1000)

            warm_mib = rss_mib(p.pid)
            return dict(
                ready_ms=ready_ms,
                idle_mib=idle_mib,
                warm_idle_mib=warm_mib,
                first_ms=statistics.median(health_times[1:]),
            )
        finally:
            p.terminate()
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()[:16]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runs', type=int, default=5)
    args = parser.parse_args()

    variants = ('node_server', 'blood_server')
    samples = {v: [] for v in variants}
    with ThreadingHTTPServer(('127.0.0.1', 0), MockProvider) as prov:
        threading.Thread(target=prov.serve_forever, daemon=True).start()
        try:
            for i in range(args.runs + 1):
                order = list(variants) if i % 2 == 0 else list(reversed(variants))
                for v in order:
                    sample = measure_node(prov.server_port) if v == 'node_server' else measure_blood(prov.server_port)
                    if i > 0:
                        samples[v].append(sample)
        finally:
            prov.shutdown()

    summary = {
        v: {k: round(statistics.median(s[k] for s in rows), 2) for k in rows[0]}
        for v, rows in samples.items()
    }
    print(json.dumps(summary, indent=2))
    out_dir = ROOT / 'bench-results'
    out_dir.mkdir(exist_ok=True)
    report = out_dir / f'w1-serve-{time.time_ns()}.json'
    report.write_text(json.dumps({
        'scenario': 'w1-serve',
        'host': {'platform': platform.platform(), 'python': platform.python_version()},
        'binaries': {'blood_sha256': sha256(BLOOD), 'blood_bytes': BLOOD.stat().st_size},
        'samples': samples,
    }, indent=2))
    print(report)


if __name__ == '__main__':
    main()
