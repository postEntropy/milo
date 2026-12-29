"""Exercise the built Blood client against local, fragmented SSE responses."""
import json
import os
from pathlib import Path
import select
import ssl
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
PATHS = {'openai': '/v1/chat/completions', 'responses': '/v1/responses', 'anthropic': '/v1/messages'}
PROMPT = 'Say "olá"\nwith a backslash \\ and café'
KEY = 'only-a-test-key'


def frame(data, event=None):
    prefix = f'event: {event}\r\n' if event else ''
    return (prefix + 'data: ' + json.dumps(data, ensure_ascii=False) + '\r\n\r\n').encode()


def delta(wire, text):
    if wire == 'openai':
        return frame({'choices': [{'index': 0, 'delta': {'content': text}, 'finish_reason': None}]})
    if wire == 'anthropic':
        return frame({'type': 'content_block_delta', 'index': 0,
                      'delta': {'type': 'text_delta', 'text': text}}, 'content_block_delta')
    return frame({'type': 'response.output_text.delta', 'delta': text}, 'response.output_text.delta')


def finish(wire):
    if wire == 'openai':
        return frame({'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]}) + b'data: [DONE]\r\n\r\n'
    if wire == 'anthropic':
        return frame({'type': 'message_stop'}, 'message_stop')
    return frame({'type': 'response.completed', 'response': {'status': 'completed'}}, 'response.completed')


def contains(value, wanted):
    if isinstance(value, dict):
        return contains(list(value.values()), wanted)
    if isinstance(value, list):
        return any(contains(item, wanted) for item in value)
    return value == wanted


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def handle(self):
        try:
            super().handle()
        except (ssl.SSLError, ConnectionResetError, BrokenPipeError):
            if not isinstance(self.connection, ssl.SSLSocket) or hasattr(self, "command"):
                raise

    def do_POST(self):
        case = self.server.case
        wire, scenario = case['wire'], case['scenario']
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        auth = (self.headers.get('x-api-key') == KEY and bool(self.headers.get('anthropic-version'))
                if wire == 'anthropic' else self.headers.get('Authorization') == 'Bearer ' + KEY)
        if (self.path != PATHS[wire] or not auth or body.get('stream') is not True
                or body.get('model') != 'fixture'
                or not contains(body.get('input' if wire == 'responses' else 'messages'), PROMPT)):
            self.send_error(400, 'Unexpected request')
            return
        case['seen'] = True
        if scenario == 'redirect':
            self.send_response(307)
            self.send_header('Location', '/never-follow')
            self.end_headers()
            return
        if scenario == 'http':
            self.send_error(401, 'Fixture rejection')
            return
        first = b': keepalive\r\n\r\n' + delta(wire, 'Olá')
        last = delta(wire, ' 🌎') + finish(wire)
        self.send_response(200)
        if scenario == 'stream':
            self.send_header('Content-Length', str(len(first) + len(last)))
        self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
        self.end_headers()
        if scenario == 'error':
            self.wfile.write(frame({'type': 'error', 'error': {'message': 'Fixture error'}}, 'error'))
            return
        split = first.index('á'.encode()) + 1
        self.wfile.write(first[:split])
        time.sleep(.015)
        self.wfile.write(first[split:])
        if scenario == 'truncated':
            return
        if not case['release'].wait(4):
            return
        self.wfile.write(last)


def check(server, wire, scenario, home):
    server.case = case = dict(wire=wire, scenario=scenario, seen=False, release=threading.Event())
    scheme = 'https' if isinstance(server.socket, ssl.SSLSocket) else 'http'
    env = dict(HOME=home, PATH=os.environ['PATH'], MILO_BACKEND='/nonexistent/milo',
               MILO_NATIVE_PROVIDER=wire, MILO_NATIVE_MODEL='fixture', MILO_NATIVE_API_KEY=KEY,
               MILO_NATIVE_BASE_URL=f'{scheme}://127.0.0.1:{server.server_port}/v1')
    if scheme == 'https' and scenario != 'untrusted':
        env['CURL_CA_BUNDLE'] = str(Path(home) / 'cert.pem')
    with subprocess.Popen([ROOT / 'scripts/milo-blood', 'run', PROMPT], cwd=home, env=env,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
        prefix = bytearray()
        try:
            if scenario == 'stream':
                deadline = time.monotonic() + 3
                while len(prefix) < len('Olá'.encode()):
                    if not select.select([p.stdout], [], [], max(0, deadline-time.monotonic()))[0]:
                        break
                    chunk = os.read(p.stdout.fileno(), 4096)
                    if not chunk:
                        break
                    prefix.extend(chunk)
                for pid in Path(f'/proc/{p.pid}/task/{p.pid}/children').read_text().split():
                    if KEY.encode() in Path(f'/proc/{pid}/cmdline').read_bytes():
                        raise AssertionError('Credential present in child arguments')
            case['release'].set()
            out, err = p.communicate(timeout=6)
        finally:
            case['release'].set()
            if p.poll() is None:
                p.kill()
    if KEY.encode() in prefix + out + err:
        raise AssertionError('Credential present in output')
    if scenario == 'untrusted':
        if case['seen'] or p.returncode == 0 or not err.strip():
            raise AssertionError('Untrusted certificate was not rejected')
        return
    if not case['seen']:
        raise AssertionError((wire, scenario, 'Request contract failed', err[:250]))
    if scenario == 'stream':
        if p.returncode or prefix != 'Olá'.encode() or out.strip() != '🌎'.encode():
            raise AssertionError((wire, 'Expected a visible delta before the second event', prefix, out, err))
    elif p.returncode == 0 or not err.strip():
        raise AssertionError((wire, scenario, 'Expected a reported failure', out, err))


if __name__ == '__main__':
    with ThreadingHTTPServer(('127.0.0.1', 0), Provider) as server, tempfile.TemporaryDirectory() as home:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for wire in PATHS:
            for scenario in ('stream', 'http', 'error', 'truncated', 'redirect'):
                check(server, wire, scenario, home)
                print(wire, scenario, 'passed')
        server.shutdown()

    with ThreadingHTTPServer(('127.0.0.1', 0), Provider) as server, tempfile.TemporaryDirectory() as home:
        cert, key = Path(home) / 'cert.pem', Path(home) / 'key.pem'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                        '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
                        '-keyout', key, '-out', cert], check=True, capture_output=True)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        check(server, 'openai', 'untrusted', home)
        check(server, 'openai', 'stream', home)
        print('Local TLS trust checks passed')
        server.shutdown()
