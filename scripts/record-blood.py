"""Append a completed local benchmark to the Blood migration log."""
import argparse
from datetime import date
import json
from pathlib import Path
import statistics

ROOT = Path(__file__).resolve().parents[1]
DOC = ROOT / 'docs/blood.md'
LABELS = {
    'first_ms': 'First output (ms)', 'wall_ms': 'Elapsed (ms)',
    'ready_ms': 'Prompt visible (ms)', 'idle_mib': 'Idle before chat (MiB)',
    'warm_idle_mib': 'Idle after first reply (MiB)', 'first_reply_ms': 'First reply (ms)',
    'second_reply_ms': 'Second reply (ms)', 'cpu_ms': 'CPU (ms)', 'tree_rss_mib': 'Peak RSS (MiB)',
}
NAMES = {
    'node_agent': 'Node loop', 'blood_agent': 'Blood loop', 'previous': 'Previous Blood',
    'node_config': 'Node (config.yml)', 'blood_config': 'Blood (config.yml)',
    'node_session': 'Node (2-turn Session)', 'blood_session': 'Blood (2-turn Session)',
    'node_write': 'Node (write/shell loop)', 'blood_write': 'Blood (write/shell loop)',
    'node_memory': 'Node (memory loop)', 'blood_memory': 'Blood (memory loop)',
    'node_mcp': 'Node (MCP stdio)', 'blood_mcp': 'Blood (MCP stdio)',
    'node_server': 'Node (`milo web`)', 'blood_server': 'Blood (`milo-blood serve`)',
    'node': 'Node', 'blood': 'Blood + Node', 'native': 'Blood direct', 'direct_node': 'Node direct',
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('title')
    parser.add_argument('report', type=Path)
    args = parser.parse_args()
    raw = args.report.read_bytes()
    data = json.loads(raw)
    samples = data['samples']
    count = len(next(iter(samples.values())))
    if count < 3 or len(samples) < 2 or any(len(rows) != count for rows in samples.values()):
        parser.error('Use at least two variants with equal sample counts of three or more.')
    name = args.report.name
    dest = DOC.parent / 'blood-results' / name
    if dest.exists() or name in DOC.read_text():
        parser.error('This report is already archived.')
    rows = [f'\n## {date.today()} · {args.title}\n',
            f'| Median of {count} | ' + ' | '.join(NAMES.get(key, key) for key in samples) + ' |',
            '| --- |' + ' ---: |' * len(samples)]
    for metric in next(iter(samples.values()))[0]:
        values = [statistics.median(s[metric] for s in group) for group in samples.values()]
        rows.append(f'| {LABELS[metric]} | ' + ' | '.join(f'{n:.2f}' for n in values) + ' |')
    rows.append(f'\n[Samples](blood-results/{name})\n')
    with dest.open('xb') as out:
        out.write(raw)
    with DOC.open('a') as out:
        out.write('\n'.join(rows))


if __name__ == '__main__':
    main()
