import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MarkHistory, sectionOf } from '../src/server/machine-history.js';
import type { MachineMark } from '../src/shared/protocol.js';

const mark = (n: number, kind: MachineMark['kind'] = 'cpu'): MachineMark => ({ n, seq: n, at: 1000 + n, kind, label: `CPU ${n}%` });
const settle = () => new Promise((r) => setTimeout(r, 50));

test('marks go to their section: workers with the CPU, the doctor’s with the office', () => {
  assert.deepEqual((['cpu', 'workers', 'mem', 'gpu', 'disk', 'doctor'] as const).map((k) => sectionOf({ kind: k })), ['cpu', 'cpu', 'mem', 'gpu', 'disk', 'office']);
});

test('history: kept per section up to its size, newest first a page at a time, back after a restart, the file rewritten once it’s twice as long', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'marks-'));
  try {
    const h = new MarkHistory(dir, 5);
    for (let i = 1; i <= 12; i++) {
      h.add(mark(i));
      await settle();
    }
    h.add(mark(99, 'mem'));
    await settle();
    assert.deepEqual(h.page('cpu', 0, 3), { total: 5, marks: [mark(12), mark(11), mark(10)] });
    assert.deepEqual(h.page('cpu', 3, 3).marks.map((m) => m.n), [9, 8]);
    assert.deepEqual(h.page('mem', 0, 10).marks.map((m) => m.n), [99]);
    // 12 lines went in; past 10 the file was written again with the newest 5, then one more appended.
    assert.ok(readFileSync(path.join(dir, 'machine-marks', 'cpu.jsonl'), 'utf8').trim().split('\n').length <= 7);
    const again = new MarkHistory(dir, 5);
    assert.deepEqual(again.page('cpu', 0, 10).marks.map((m) => m.n), [12, 11, 10, 9, 8]);
    assert.equal(again.page('gpu', 0, 10).total, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
