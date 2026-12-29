"""Local provider for deterministic agent-loop checks. No external services."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
PATHS = {'openai': '/v1/chat/completions', 'anthropic': '/v1/messages', 'responses': '/v1/responses'}
TOOLS = ('list_dir', 'read_file')
CONTENT = 'MILO-FIXTURE-4276'
FILE = 'note.txt'
PROMPT = 'List the folder and read the note.'
ANSWER = 'Milo benchmark ready.'


def setup(home, env):
    folder = Path(home) / 'workspace'
    folder.mkdir()
    (folder / FILE).write_text(CONTENT + '\n')
    env.update(MILO_NATIVE_ROOT=str(folder), MILO_NATIVE_TOOLS=','.join(TOOLS))
    return folder


def sse(kind=None, **data):
    if kind:
        data['type'] = kind
    prefix = f'event: {kind}\n' if kind else ''
    return (prefix + 'data: ' + json.dumps(data) + '\n\n').encode()


def chat(delta, stop=None):
    return sse(choices=[dict(index=0, delta=delta, finish_reason=stop)])


def calls(wire, batch):
    """Split each argument at a non-JSON boundary. Use distinct item and call IDs."""
    items = []
    for index, (cid, name, path) in enumerate(batch):
        args = json.dumps({'path': path})
        parts = [args[:5], args[5:]]
        if wire == 'openai':
            yield chat(dict(tool_calls=[dict(index=index, id=cid, type='function',
                                            function=dict(name=name, arguments=parts[0]))]))
            yield chat(dict(tool_calls=[dict(index=index, function=dict(arguments=parts[1]))]))
        elif wire == 'anthropic':
            yield sse('content_block_start', index=index,
                      content_block=dict(type='tool_use', id=cid, name=name, input={}))
            for part in parts:
                yield sse('content_block_delta', index=index, delta=dict(type='input_json_delta', partial_json=part))
            yield sse('content_block_stop', index=index)
        else:
            item = dict(type='function_call', id='fc_' + cid, call_id=cid, name=name, arguments='')
            yield sse('response.output_item.added', output_index=index, item=item)
            for part in parts:
                yield sse('response.function_call_arguments.delta', item_id=item['id'], output_index=index, delta=part)
            item['arguments'] = args
            yield sse('response.function_call_arguments.done', item_id=item['id'], output_index=index, arguments=args)
            yield sse('response.output_item.done', output_index=index, item=item)
            items.append(item)
    if wire == 'openai':
        yield chat({}, 'tool_calls') + b'data: [DONE]\n\n'
    elif wire == 'anthropic':
        yield sse('message_delta', delta={'stop_reason': 'tool_use'})
        yield sse('message_stop')
    else:
        yield sse('response.completed', response=dict(status='completed', output=items))


def answer(wire):
    if wire == 'openai':
        return chat(dict(content=ANSWER)) + chat({}, 'stop') + b'data: [DONE]\n\n'
    if wire == 'anthropic':
        return (sse('content_block_delta', index=0, delta=dict(type='text_delta', text=ANSWER))
                + sse('message_delta', delta={'stop_reason': 'end_turn'}) + sse('message_stop'))
    return (sse('response.output_text.delta', delta=ANSWER)
            + sse('response.completed', response=dict(status='completed', output=[])))


def transcript(wire, body):
    requests, results = {}, {}
    for msg in body.get('messages', body.get('input', [])):
        if wire == 'openai':
            for call in msg.get('tool_calls', []):
                fn = call['function']
                requests[call['id']] = fn['name'], json.loads(fn['arguments'])
            if msg.get('role') == 'tool':
                results[msg['tool_call_id']] = msg['content']
        elif wire == 'anthropic' and isinstance(msg.get('content'), list):
            for block in msg['content']:
                if block['type'] == 'tool_use':
                    requests[block['id']] = block['name'], block['input']
                if block['type'] == 'tool_result':
                    results[block['tool_use_id']] = block['content']
        elif wire == 'responses':
            if msg.get('type') == 'function_call':
                requests[msg['call_id']] = msg['name'], json.loads(msg['arguments'])
            if msg.get('type') == 'function_call_output':
                results[msg['call_id']] = msg['output']
    return requests, results


class AgentProvider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        try:
            wire = self.server.wire
            if self.path != PATHS[wire]:
                raise ValueError('Wrong provider endpoint')
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            offered = {t.get('function', t)['name'] for t in body.get('tools', [])}
            if offered != set(TOOLS) or body.get('stream') is not True:
                raise ValueError(f'Unexpected tools or streaming mode: {offered}')
            requests, results = transcript(wire, body)
            phase = self.server.phase
            rounds = self.server.rounds
            if phase > len(rounds):
                raise ValueError('Extra request after the final answer')
            expected = {cid: (name, {'path': path}) for batch in rounds[:phase] for cid, name, path in batch}
            if requests != expected or results.keys() != expected.keys():
                raise ValueError(f'Expected {expected}, got {requests}, result IDs {list(results)}')
            for cid, (tool, _) in requests.items():
                marker = CONTENT if tool == 'read_file' else FILE
                if marker not in str(results[cid]):
                    raise ValueError(f'Missing {marker} in result for {cid}: {str(results[cid])[:150]}')
            data = b''.join(calls(wire, rounds[phase])) if phase < len(rounds) else answer(wire)
            self.server.phase += 1
        except (ValueError, TypeError, KeyError) as err:
            self.server.failure = str(err)
            self.send_error(400, 'Fixture rejected request')
            return
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def reset(server, wire='openai', batch=False):
    server.wire = wire
    server.phase = 0
    server.failure = None
    pair = [('call_list', 'list_dir', '.'), ('call_read', 'read_file', FILE)]
    server.rounds = [pair] if batch else [[item] for item in pair]


def verify(server):
    if server.failure or server.phase != len(server.rounds) + 1:
        raise RuntimeError(server.failure or f'Only received {server.phase} provider requests')
