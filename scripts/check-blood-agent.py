"""Exercise the Blood native agent loop across all three provider wire formats and P1 edge cases."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import blood_agent_fixture as fixture

ROOT = Path(__file__).resolve().parents[1]
BIN = ROOT / 'cli-blood/milo-blood'
SECRET = 'OUTSIDE-ROOT-SECRET-9911'


def run_blood(port, wire, home, prompt=fixture.PROMPT, extra_env=None, json_mode=False, timeout=15):
    env = dict(
        PATH=os.environ['PATH'],
        HOME=str(home),
        MILO_HOME=str(home),
        MILO_BACKEND='/nonexistent/milo',
        MILO_NATIVE_PROVIDER=wire,
        MILO_NATIVE_MODEL='fixture',
        MILO_NATIVE_API_KEY='fixture-key',
        MILO_NATIVE_BASE_URL=f'http://127.0.0.1:{port}/v1',
        NO_COLOR='1',
    )
    fixture.setup(home, env)
    if extra_env:
        env.update(extra_env)
    cmd = [str(BIN), 'run']
    if json_mode:
        cmd.append('--json')
    cmd.append(prompt)
    return subprocess.run(
        cmd,
        cwd=home,
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def parse_ndjson(stdout):
    events = []
    for lineno, line in enumerate(stdout.splitlines(), 1):
        if not line.strip():
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError as err:
            raise AssertionError(f'Invalid NDJSON on line {lineno}: {err}: {line!r}') from err
    return events


def check_standard_matrix():
    with ThreadingHTTPServer(('127.0.0.1', 0), fixture.AgentProvider) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for wire in fixture.PATHS:
                for batch in (False, True):
                    for json_mode in (False, True):
                        fixture.reset(server, wire=wire, batch=batch)
                        with tempfile.TemporaryDirectory() as home:
                            proc = run_blood(server.server_port, wire, Path(home), json_mode=json_mode)
                        fixture.verify(server)
                        if proc.returncode != 0:
                            raise AssertionError((wire, batch, json_mode, proc.returncode, proc.stdout, proc.stderr))
                        if json_mode:
                            events = parse_ndjson(proc.stdout)
                            types = [e.get('type') for e in events]
                            if 'tool-start' not in types or 'tool-end' not in types or types[-1] != 'done':
                                raise AssertionError((wire, batch, 'Unexpected NDJSON events', types))
                            text = ''.join(e.get('delta', '') for e in events if e.get('type') == 'text-delta')
                            if text.strip() != fixture.ANSWER:
                                raise AssertionError((wire, batch, 'Unexpected JSON text', text))
                        elif proc.stdout.strip() != fixture.ANSWER:
                            raise AssertionError((wire, batch, proc.stdout, proc.stderr))
                    mode = 'batch' if batch else 'sequential'
                    print(f'{wire} {mode} (text + json) passed')
        finally:
            server.shutdown()


class EdgeCaseProvider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        case = self.server.case
        wire = case['wire']
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        results = {}
        for msg in body.get('messages', body.get('input', [])):
            if wire == 'openai' and msg.get('role') == 'tool':
                results[msg['tool_call_id']] = msg['content']
            elif wire == 'anthropic' and isinstance(msg.get('content'), list):
                for block in msg['content']:
                    if block.get('type') == 'tool_result':
                        results[block['tool_use_id']] = block['content']
            elif wire == 'responses' and msg.get('type') == 'function_call_output':
                results[msg['call_id']] = msg['output']
        phase = case['phase']
        case['phase'] += 1

        if case['kind'] == 'traversal':
            if phase == 0:
                data = b''.join(fixture.calls(wire, [('call_escape', 'read_file', '../secret.txt')]))
            else:
                res = str(results.get('call_escape', ''))
                if SECRET in res:
                    case['failure'] = 'Path traversal leaked secret outside MILO_NATIVE_ROOT'
                    self.send_error(400, 'Leaked secret')
                    return
                if 'escapes' not in res.lower() and 'outside' not in res.lower():
                    case['failure'] = f'Unexpected traversal error text: {res!r}'
                    self.send_error(400, 'Unexpected result')
                    return
                case['observed'] = res
                data = fixture.answer(wire)
        elif case['kind'] == 'unknown_tool':
            if phase == 0:
                data = b''.join(fixture.calls(wire, [('call_unk', 'delete_everything', '.')]))
            else:
                res = str(results.get('call_unk', ''))
                if 'not supported' not in res.lower() and 'unknown' not in res.lower():
                    case['failure'] = f'Unexpected unknown-tool error text: {res!r}'
                    self.send_error(400, 'Unexpected result')
                    return
                case['observed'] = res
                data = fixture.answer(wire)
        elif case['kind'] == 'bad_json_args':
            if phase == 0:
                data = (
                    fixture.chat(dict(tool_calls=[dict(
                        index=0,
                        id='call_bad',
                        type='function',
                        function=dict(name='read_file', arguments='{not valid\njson'),
                    )]))
                    + fixture.chat({}, 'tool_calls')
                    + b'data: [DONE]\n\n'
                )
            else:
                res = str(results.get('call_bad', ''))
                if not res:
                    case['failure'] = 'Missing error result for invalid tool JSON'
                    self.send_error(400, 'Missing result')
                    return
                case['observed'] = res
                data = fixture.answer(wire)
        elif case['kind'] == 'multiline_json_args':
            if phase == 0:
                pretty = '{\n  "path": "note.txt"\n}'
                data = (
                    fixture.chat(dict(tool_calls=[dict(
                        index=0,
                        id='call_pretty',
                        type='function',
                        function=dict(name='read_file', arguments=pretty),
                    )]))
                    + fixture.chat({}, 'tool_calls')
                    + b'data: [DONE]\n\n'
                )
            else:
                res = str(results.get('call_pretty', ''))
                if fixture.CONTENT not in res:
                    case['failure'] = f'Expected file content for multiline JSON args, got: {res!r}'
                    self.send_error(400, 'Missing content')
                    return
                case['observed'] = res
                data = fixture.answer(wire)
        elif case['kind'] == 'incomplete_length':
            if phase > 0:
                case['failure'] = 'Tool was executed after finish_reason=length!'
                self.send_error(400, 'Unexpected second round')
                return
            data = (
                fixture.chat(dict(tool_calls=[dict(
                    index=0,
                    id='call_trunc',
                    type='function',
                    function=dict(name='list_dir', arguments='{"path":"."}'),
                )]))
                + fixture.chat({}, 'length')
                + b'data: [DONE]\n\n'
            )
        elif case['kind'] == 'responses_incomplete':
            if phase > 0:
                case['failure'] = 'Tool was executed after response.incomplete!'
                self.send_error(400, 'Unexpected second round')
                return
            item = dict(type='function_call', id='fc_1', call_id='call_inc', name='list_dir', arguments='{"path":"."}')
            data = (
                fixture.sse('response.output_item.added', output_index=0, item=item)
                + fixture.sse('response.output_item.done', output_index=0, item=item)
                + fixture.sse('response.incomplete', response=dict(status='incomplete', incomplete_details=dict(reason='max_output_tokens'), output=[item]))
            )
        elif case['kind'] == 'malformed_sse':
            data = b'data: {not-valid-json\n\ndata: [DONE]\n\n'
        elif case['kind'] == 'anthropic_initial_input':
            if phase == 0:
                data = (
                    fixture.sse('content_block_start', index=0,
                                content_block=dict(type='tool_use', id='tu_init', name='read_file', input={'path': fixture.FILE}))
                    + fixture.sse('content_block_stop', index=0)
                    + fixture.sse('message_delta', delta={'stop_reason': 'tool_use'})
                    + fixture.sse('message_stop')
                )
            else:
                res = str(results.get('tu_init', ''))
                if fixture.CONTENT not in res:
                    case['failure'] = f'Anthropic initial input was lost, got: {res!r}'
                    self.send_error(400, 'Missing content')
                    return
                case['observed'] = res
                data = fixture.answer('anthropic')
        elif case['kind'] == 'stalled':
            if phase > 10:
                case['failure'] = 'Agent loop did not detect repeated identical tool actions'
                self.send_error(400, 'Infinite stalled loop')
                return
            data = b''.join(fixture.calls(wire, [(f'call_{phase}', 'list_dir', '.')]))
        elif case['kind'] == 'max_rounds':
            if phase > 20:
                case['failure'] = 'Agent loop did not enforce NATIVE_MAX_ROUNDS'
                self.send_error(400, 'Infinite loop')
                return
            tool = 'list_dir' if phase % 2 == 0 else 'read_file'
            path = '.' if tool == 'list_dir' else fixture.FILE
            data = b''.join(fixture.calls(wire, [(f'call_{phase}', tool, path)]))
        else:
            self.send_error(400, 'Unknown scenario')
            return

        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def check_edge_cases():
    with ThreadingHTTPServer(('127.0.0.1', 0), EdgeCaseProvider) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for wire in fixture.PATHS:
                for kind in ('traversal', 'unknown_tool'):
                    server.case = dict(kind=kind, wire=wire, phase=0, failure=None, observed=None)
                    with tempfile.TemporaryDirectory() as home:
                        (Path(home) / 'secret.txt').write_text(SECRET + '\n')
                        proc = run_blood(server.server_port, wire, Path(home), json_mode=True)
                    if server.case['failure']:
                        raise AssertionError((wire, kind, server.case['failure']))
                    if proc.returncode != 0:
                        raise AssertionError((wire, kind, proc.returncode, proc.stdout, proc.stderr))
                    events = parse_ndjson(proc.stdout)
                    if events[-1].get('type') != 'done':
                        raise AssertionError((wire, kind, 'Missing final done event', events))
                    print(f'edge {wire} {kind} passed')

            for kind in ('bad_json_args', 'multiline_json_args'):
                server.case = dict(kind=kind, wire='openai', phase=0, failure=None, observed=None)
                with tempfile.TemporaryDirectory() as home:
                    proc = run_blood(server.server_port, 'openai', Path(home), json_mode=True)
                if server.case['failure']:
                    raise AssertionError((kind, server.case['failure']))
                if proc.returncode != 0:
                    raise AssertionError((kind, proc.returncode, proc.stdout, proc.stderr))
                events = parse_ndjson(proc.stdout)
                if events[-1].get('type') != 'done':
                    raise AssertionError((kind, 'Missing final done event', events))
                print(f'edge {kind} (NDJSON validated) passed')

            # Anthropic initial content_block_start.input without deltas
            server.case = dict(kind='anthropic_initial_input', wire='anthropic', phase=0, failure=None, observed=None)
            with tempfile.TemporaryDirectory() as home:
                proc = run_blood(server.server_port, 'anthropic', Path(home), json_mode=True)
            if server.case['failure'] or proc.returncode != 0:
                raise AssertionError(('anthropic_initial_input', server.case['failure'], proc.returncode, proc.stdout, proc.stderr))
            parse_ndjson(proc.stdout)
            print('edge anthropic_initial_input passed')

            # Incomplete responses must NEVER execute tools
            for kind, wire in (('incomplete_length', 'openai'), ('responses_incomplete', 'responses')):
                server.case = dict(kind=kind, wire=wire, phase=0, failure=None, observed=None)
                with tempfile.TemporaryDirectory() as home:
                    proc = run_blood(server.server_port, wire, Path(home), json_mode=True)
                if server.case['failure']:
                    raise AssertionError((kind, server.case['failure']))
                if server.case['phase'] != 1:
                    raise AssertionError((kind, f'Expected exactly 1 round, got {server.case["phase"]}'))
                events = parse_ndjson(proc.stdout)
                if any(e.get('type') == 'tool-start' for e in events):
                    raise AssertionError((kind, 'Executed tool on incomplete response', events))
                print(f'edge {kind} (no tool execution) passed')

            # Malformed SSE JSON must fail non-zero
            server.case = dict(kind='malformed_sse', wire='openai', phase=0, failure=None, observed=None)
            with tempfile.TemporaryDirectory() as home:
                proc = run_blood(server.server_port, 'openai', Path(home), json_mode=True)
            if proc.returncode == 0:
                raise AssertionError(('malformed_sse', 'Expected non-zero exit on malformed SSE JSON', proc.stdout, proc.stderr))
            print('edge malformed_sse (failed non-zero) passed')

            # Exact round counts for stalled (6) and max_rounds (12)
            server.case = dict(kind='stalled', wire='openai', phase=0, failure=None, observed=None)
            with tempfile.TemporaryDirectory() as home:
                proc = run_blood(server.server_port, 'openai', Path(home), timeout=20)
            if server.case['failure'] or server.case['phase'] != 6 or 'Paused:' not in proc.stderr:
                raise AssertionError(('stalled', server.case, proc.returncode, proc.stdout, proc.stderr))
            print('edge stalled passed (exact 6 rounds)')

            server.case = dict(kind='max_rounds', wire='openai', phase=0, failure=None, observed=None)
            with tempfile.TemporaryDirectory() as home:
                proc = run_blood(server.server_port, 'openai', Path(home), timeout=20)
            if server.case['failure'] or server.case['phase'] != 12 or 'Paused:' not in proc.stderr:
                raise AssertionError(('max_rounds', server.case, proc.returncode, proc.stdout, proc.stderr))
            print('edge max_rounds passed (exact 12 rounds)')
        finally:
            server.shutdown()


if __name__ == '__main__':
    check_standard_matrix()
    check_edge_cases()
    print('All agent-loop checks passed')
