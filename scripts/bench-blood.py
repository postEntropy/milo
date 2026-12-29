"""Linux CLI benchmark. Each invocation gets a fresh home and a loopback provider."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import platform
import pty
import re
import resource
import termios
import select
import signal
import statistics
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import blood_agent_fixture as agent

ROOT = Path(__file__).resolve().parents[1]
NODE = ROOT / 'dist/bin/cli.js'
BLOOD = ROOT / 'cli-blood/milo-blood'
TOKENS = ['Milo', ' benchmark', ' ready.']


class Provider(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != '/v1/chat/completions':
            self.send_error(404)
            return
        payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        messages = payload['messages']
        # Summaries also quote the prompts. Only match the actual turn.
        content = messages[-1]['content']
        prompt = content if isinstance(content, str) else ''.join(
            part.get('text', '') for part in content)

        followup = prompt == 'Second probe'
        reset = prompt == 'Fresh probe'
        cancel = prompt == 'Cancel probe'
        if reset and any('benchmark ready' in str(m) for m in messages[:-1]):
            self.send_error(400, 'Old Session history after /clear')
            return
        if followup and not any(m['role'] == 'assistant' and 'benchmark ready' in str(m)
                                for m in messages[:-1]):
            self.send_error(400, 'Missing first reply in Session history')
            return
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        tokens = ['Session', ' verified.'] if followup else TOKENS
        if reset:
            tokens = ['Fresh history.']
        if cancel:
            tokens = ['Cancel in progress.']
        for token in tokens:
            choice = {'index': 0, 'delta': {'content': token}, 'finish_reason': None}
            self.wfile.write(b'data: ' + json.dumps({'choices': [choice]}).encode() + b'\n\n')
            self.wfile.flush()
            if cancel:
                # The client must close its HTTP request when Ctrl+C interrupts the turn.
                self.connection.settimeout(5)
                try:
                    closed = self.connection.recv(1) == b''
                except ConnectionResetError:
                    closed = True
                if closed:
                    self.server.cancelled.set()
                return
            time.sleep(.02)
        self.wfile.write(b'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')

    def log_message(self, *args):
        pass


def child_pids(pid):
    return [int(value) for value in Path(f'/proc/{pid}/task/{pid}/children').read_text().split()]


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


def environment(home, port, native=False):
    config = dict(provider='bench', model='fixture', memory=dict(derive=False),
                  providers=dict(bench=dict(baseURL=f'http://127.0.0.1:{port}/v1',
                                            wire='openai', keyless=True)))
    Path(home, 'config.yml').write_text(json.dumps(config))
    env = dict(PATH=os.environ['PATH'], HOME=home, MILO_HOME=home,
               MILO_BACKEND=str(NODE), TERM='xterm-256color')
    if native:
        env.update(MILO_NATIVE_PROVIDER='openai', MILO_NATIVE_MODEL='fixture',
                   MILO_NATIVE_BASE_URL=f'http://127.0.0.1:{port}/v1',
                   MILO_NATIVE_API_KEY='fixture-key', MILO_BACKEND='/nonexistent/milo')
    return env


def measure(executable, port, native=False, tool_turn=False):
    with tempfile.TemporaryDirectory() as home, tempfile.TemporaryFile() as errors:
        env = environment(home, port, native)
        env['NO_COLOR'] = '1'
        if tool_turn:
            agent.setup(home, env)
        out = bytearray()
        peak = 0
        first = None
        before = cpu()
        start = time.perf_counter()
        with subprocess.Popen([executable, 'run', agent.PROMPT if tool_turn else 'Reply briefly.'], cwd=home, env=env,
                              stdout=subprocess.PIPE, stderr=errors, start_new_session=True) as p:
            try:
                while True:
                    if time.perf_counter() - start > 15:
                        raise TimeoutError(executable)
                    peak = max(peak, tree_rss(p.pid))
                    if select.select([p.stdout], [], [], .005)[0]:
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
        if p.returncode or out.decode().strip() != ''.join(TOKENS):
            errors.seek(0)
            raise RuntimeError((str(executable), p.returncode, out, errors.read()[-1500:]))
        return dict(first_ms=(first-start)*1000, wall_ms=(end-start)*1000,
                    cpu_ms=(cpu()-before)*1000, tree_rss_mib=peak/2**20)


@contextmanager
def terminal(executable, port, native=False):
    with tempfile.TemporaryDirectory() as home:
        env = environment(home, port, native)
        master, slave = pty.openpty()
        try:
            termios.tcsetwinsize(slave, (24, 80))
            original = termios.tcgetattr(slave)
            before = cpu()
            start = time.perf_counter()
            with subprocess.Popen([executable], env=env, cwd=home, start_new_session=True,
                                  stdin=slave, stdout=slave, stderr=slave) as p:
                peak = 0

                def settle(seconds):
                    nonlocal peak
                    deadline = time.perf_counter() + seconds
                    while time.perf_counter() < deadline:
                        peak = max(peak, tree_rss(p.pid))
                        time.sleep(.005)

                def read_until(pattern, timeout=8):
                    nonlocal peak
                    deadline = time.perf_counter() + timeout
                    raw = bytearray()
                    while time.perf_counter() < deadline:
                        peak = max(peak, tree_rss(p.pid))
                        if select.select([master], [], [], .005)[0]:
                            raw.extend(os.read(master, 65536))
                            screen = re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]', b'', raw)
                            if re.search(pattern, screen.decode(errors='replace')):
                                return time.perf_counter()
                        elif p.poll() is not None:
                            break
                    raise RuntimeError((str(executable), pattern, raw[-800:]))

                def submit(text):
                    os.write(master, text.encode())
                    settle(.08)  # Let Ink distinguish Enter from a multi-line paste.
                    sent = time.perf_counter()
                    os.write(master, b'\r')
                    return sent

                try:
                    ready = read_until(r'› |❯ |[>] ')
                    settle(.2)
                    if executable == BLOOD and child_pids(p.pid):
                        raise RuntimeError('The core started before the first prompt')
                    metrics = dict(ready_ms=(ready-start)*1000, idle_mib=tree_rss(p.pid)/2**20)
                    yield p, master, slave, metrics, submit, read_until, settle
                    children = child_pids(p.pid)
                    os.write(master, b'\x03')
                    p.wait(timeout=4)
                    if termios.tcgetattr(slave) != original:
                        raise RuntimeError(f'{executable} left the terminal settings changed')
                    if p.returncode not in (0, 130):
                        raise RuntimeError(f'{executable} did not exit cleanly: {p.returncode}')
                    if any(Path(f'/proc/{pid}').exists() for pid in children):
                        raise RuntimeError('A child outlived the terminal')
                    metrics.update(cpu_ms=(cpu()-before)*1000, tree_rss_mib=peak/2**20)
                finally:
                    if p.poll() is None:
                        os.killpg(p.pid, signal.SIGKILL)
        finally:
            os.close(master)
            os.close(slave)


def measure_tui(executable, port, native=False):
    with terminal(executable, port, native) as (p, _, slave, metrics, submit, read_until, settle):
        sent = submit('First probe')
        first = read_until(r'benchmark ready\.')
        settle(.35)
        metrics['warm_idle_mib'] = tree_rss(p.pid)/2**20
        children = child_pids(p.pid)
        termios.tcsetwinsize(slave, (20, 64))
        os.kill(p.pid, signal.SIGWINCH)
        settle(.1)
        again = submit('Second probe')
        second = read_until(r'Session verified\.')
        settle(.35)
        if native and (children or child_pids(p.pid)):
            raise RuntimeError('Unexpected background child in direct provider mode')
        if executable == BLOOD and not native and (len(children) != 1 or child_pids(p.pid) != children):
            raise RuntimeError('Expected one persistent core across both turns')
        metrics.update(first_reply_ms=(first-sent)*1000, second_reply_ms=(second-again)*1000)
    return metrics


def check_tui(server, native=False):
    # A client may wait for shutdown before closing its end of stdin.
    with tempfile.TemporaryDirectory() as home:
        with subprocess.Popen([NODE, 'run', '--stdio'], cwd=home, stdin=subprocess.PIPE,
                              env=environment(home, server.server_port)) as core:
            try:
                core.stdin.write(b'{"type":"shutdown"}\n')
                core.stdin.flush()
                if core.wait(timeout=5):
                    raise RuntimeError('Core shutdown failed')
            finally:
                if core.poll() is None:
                    core.kill()

    server.cancelled = threading.Event()
    with terminal(BLOOD, server.server_port, native) as (p, master, _, _, submit, read_until, settle):
        submit('First probe')
        read_until(r'benchmark ready\.')
        settle(.25)
        core = child_pids(p.pid)
        if len(core) != (0 if native else 1):
            raise RuntimeError('Unexpected child count after the first turn')
        submit('Cancel probe')
        read_until(r'Cancel in progress\.')
        os.write(master, b'\x03')
        if not server.cancelled.wait(timeout=3):
            raise RuntimeError('Ctrl+C left the provider request running')
        settle(.3)
        submit('Second probe')
        read_until(r'Session verified\.')
        settle(.25)
        submit('/clear')
        read_until(r'new Session')
        submit('Fresh probe')
        read_until(r'Fresh history\.')
        settle(.25)
        if child_pids(p.pid) != core:
            raise RuntimeError('Cancellation or /clear replaced the running core')
    print('TUI cancellation, continuation, Session reset and shutdown passed.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runs', type=int, default=10)
    parser.add_argument('--node-only', action='store_true')
    parser.add_argument('--tui', action='store_true', help='Drive two turns in a pseudo-terminal')
    parser.add_argument('--check-tui', action='store_true', help='Exercise native terminal lifecycle')
    parser.add_argument('--native', action='store_true', help='Include direct OpenAI text chat without the agent')
    parser.add_argument('--agent', action='store_true', help='Compare two real read-only tools across three provider rounds')
    parser.add_argument('--previous', type=Path, help='Compare a previous Blood binary on a text-only run')
    args = parser.parse_args()
    if (args.agent or args.previous) and (args.native or args.tui or args.check_tui or args.node_only or (args.agent and args.previous)):
        parser.error('Use --agent and --previous separately from other scenarios')
    if args.native and args.node_only:
        parser.error('--native requires the Blood executable')
    scenario = 'tui' if args.tui else 'run'
    benchmark = measure_tui if args.tui else measure
    if args.runs < 1:
        parser.error('Runs must be positive.')
    commands = {'node': NODE}
    if not args.node_only:
        commands['blood'] = BLOOD
    if args.native:
        scenario += '-direct'
        if not args.tui and not args.check_tui:
            driver = ROOT / 'bench-results/direct-node.cjs'
            subprocess.run([ROOT / 'node_modules/.bin/esbuild', 'scripts/bench-blood-provider.ts',
                            '--bundle', '--platform=node', '--packages=external', '--format=cjs',
                            '--log-level=error', f'--outfile={driver}'], cwd=ROOT, check=True)
            driver.chmod(0o755)
            commands['direct_node'] = driver
        commands['native'] = BLOOD
    if args.agent:
        scenario = 'agent'
        driver = ROOT / 'bench-results/agent-node.mjs'
        subprocess.run([ROOT / 'node_modules/.bin/esbuild', 'scripts/bench-blood-agent.ts',
                        '--bundle', '--platform=node', '--packages=external', '--format=esm',
                        '--log-level=error', f'--outfile={driver}'], cwd=ROOT, check=True)
        driver.chmod(0o755)
        commands = {'node_agent': driver, 'blood_agent': BLOOD}
    elif args.previous:
        scenario = 'text-control'
        commands = {'previous': args.previous.resolve(), 'native': BLOOD}
    samples = {name: [] for name in commands}
    handler = agent.AgentProvider if args.agent else Provider
    with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        if args.check_tui:
            check_tui(server, args.native)
            server.shutdown()
            return
        for i in range(args.runs + 1):
            order = list(commands)
            offset = i % len(order)
            for name in order[offset:] + order[:offset]:
                if args.agent:
                    agent.reset(server)
                    try:
                        sample = measure(commands[name], server.server_port, native=True, tool_turn=True)
                    except RuntimeError:
                        if server.failure:
                            raise RuntimeError(server.failure)
                        raise
                    agent.verify(server)
                else:
                    sample = benchmark(commands[name], server.server_port, name in ('native', 'direct_node', 'previous'))
                if i:
                    samples[name].append(sample)
        server.shutdown()
    medians = {name: {key: round(statistics.median(s[key] for s in rows), 2)
                      for key in rows[0]} for name, rows in samples.items()}
    report = dict(scenario=scenario, platform=platform.platform(), node=subprocess.check_output(
        ['node', '-v'], text=True).strip(), head=subprocess.check_output(
        ['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip(),
        dirty=bool(subprocess.check_output(['git', 'status', '--porcelain'], cwd=ROOT)),
        executables={name: dict(bytes=path.stat().st_size,
                               sha256=hashlib.sha256(path.read_bytes()).hexdigest())
                     for name, path in commands.items()},
        medians=medians, samples=samples)
    path = ROOT / 'bench-results' / f'{scenario}-{time.time_ns()}.json'
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(medians, indent=2), path, sep='\n')


if __name__ == '__main__':
    main()
