import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MachineMarks, step, type Gauge } from '../src/server/machine-marks.js';
import { parsePs, parseWinProcs, parseWinSpec, topProcs } from '../src/server/machine-probe.js';
import { markIndex, markLine } from '../src/shared/machine.js';
import type { MachineProc, MachineState } from '../src/shared/protocol.js';

test('Windows processes: _Total and Idle out, #n instances added up under one name, CPU over every core', () => {
  const json = JSON.stringify([
    { Name: '_Total', PercentProcessorTime: 400, WorkingSetPrivate: 9e9 },
    { Name: 'Idle', PercentProcessorTime: 300, WorkingSetPrivate: 0 },
    { Name: 'chrome', PercentProcessorTime: 40, WorkingSetPrivate: 100 },
    { Name: 'chrome#1', PercentProcessorTime: 20, WorkingSetPrivate: 50 },
    { Name: 'node', PercentProcessorTime: 80, WorkingSetPrivate: 10 },
  ]);
  assert.deepEqual(parseWinProcs(json, 4), [
    { name: 'chrome', cpu: 15, mem: 150 },
    { name: 'node', cpu: 20, mem: 10 },
  ]);
  // One process comes back as an object, not a list.
  assert.deepEqual(parseWinProcs('{"Name":"node","PercentProcessorTime":8,"WorkingSetPrivate":1}', 8), [{ name: 'node', cpu: 1, mem: 1 }]);
  assert.deepEqual(parseWinProcs('', 8), []);
});

test('ps: names only, macOS paths with spaces cut to the program, memory from KB', () => {
  const out = ' 12.0  2048 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n  4.0 1024 node\n  4.0 1024 node\ngarbage\n';
  assert.deepEqual(parsePs(out, 2), [
    { name: 'Google Chrome', cpu: 6, mem: 2048 * 1024 },
    { name: 'node', cpu: 4, mem: 2048 * 1024 },
  ]);
});

test('top processes by CPU or by memory', () => {
  const procs: MachineProc[] = [
    { name: 'a', cpu: 1, mem: 30 },
    { name: 'b', cpu: 9, mem: 10 },
    { name: 'c', cpu: 5, mem: 20 },
  ];
  assert.deepEqual(topProcs(procs, 'cpu', 2).map((p) => p.name), ['b', 'c']);
  assert.deepEqual(topProcs(procs, 'mem').map((p) => p.name), ['a', 'c', 'b']);
});

test('Windows spec: one GPU or many, fixed disks', () => {
  const s = parseWinSpec('{"gpus":{"Name":"NVIDIA RTX 3060","AdapterRAM":4293918720},"disks":[{"DeviceID":"C:","Size":500,"FreeSpace":100},{"DeviceID":"P:","Size":2000,"FreeSpace":900}]}');
  assert.deepEqual(s.gpus, [{ name: 'NVIDIA RTX 3060' }], '4 GB or more says 0xFFF00000, which is no size');
  assert.deepEqual(s.disks, [{ id: 'C:', size: 500, free: 100 }, { id: 'P:', size: 2000, free: 900 }]);
  assert.deepEqual(parseWinSpec('{"gpus":[{"Name":"Basic","AdapterRAM":null},{"Name":"iGPU","AdapterRAM":536870912}],"disks":[]}').gpus, [{ name: 'Basic' }, { name: 'iGPU', mem: 536870912 }]);
});

test('a gauge pins rising a level or a jump, and a reading bouncing on a line pins nothing', () => {
  const run = (values: number[]) => {
    let g: Gauge | undefined;
    const pins: string[] = [];
    for (const v of values) {
      const r = step(g, v, 'CPU');
      g = r.gauge;
      if (r.label) pins.push(r.label);
    }
    return pins;
  };
  assert.deepEqual(run([95]), [], 'the first reading is where it starts');
  assert.deepEqual(run([60, 69, 71, 69, 71, 68, 72]), ['CPU 71%']);
  assert.deepEqual(run([60, 71, 61, 71, 59, 71]), ['CPU 71%', 'CPU 71%'], 'only 10 under the line lets go');
  assert.deepEqual(run([60, 75, 92]), ['CPU 75%', 'CPU 92%']);
  assert.deepEqual(run([10, 40, 10]), ['CPU 10% → 40%', 'CPU 40% → 10%']);
  assert.deepEqual(run([10, 80]), ['CPU 80%'], 'one pin for a jump that rises a level');
});

test('pins get what was running, one look at a time and at most once in the gap', async () => {
  let looks = 0;
  let answer: (p: MachineProc[]) => void = () => {};
  let now = 0;
  let changed = 0;
  const marks = new MachineMarks({
    probe: () => {
      looks++;
      return new Promise((r) => (answer = r));
    },
    changed: () => changed++,
    window: 60,
    gap: 30_000,
    now: () => now,
  });
  marks.sample(1, 10, 50, 2);
  assert.equal(looks, 0, 'nothing happened yet');
  marks.sample(2, 95, 50, 3);
  assert.deepEqual(marks.marks.map((m) => [m.n, m.seq, m.kind, m.label]), [
    [1, 2, 'cpu', 'CPU 95%'],
    [2, 2, 'workers', '👷 2 → 3'],
  ]);
  assert.equal(looks, 1);
  now = 5_000;
  marks.sample(3, 95, 95, 3);
  assert.equal(looks, 1, 'still looking: the memory pin waits for the same look');
  answer([
    { name: 'node', cpu: 40, mem: 1 },
    { name: 'chrome', cpu: 10, mem: 9 },
  ]);
  await new Promise((r) => setImmediate(r));
  assert.equal(changed, 1);
  assert.deepEqual(marks.marks.map((m) => m.procs?.[0].name), ['node', 'node', 'chrome'], 'by CPU, but memory pins by memory');
  now = 20_000;
  marks.sample(4, 10, 95, 3);
  assert.equal(looks, 1, 'within the gap: the last look');
  assert.equal(marks.marks.at(-1)?.procs?.[0].name, 'node');
  now = 60_000;
  marks.sample(5, 95, 95, 3);
  assert.equal(looks, 2);
  // Off the graph's left edge, and never more than 12.
  marks.sample(70, 95, 95, 3);
  assert.deepEqual(marks.marks.map((m) => m.seq), []);
  for (let i = 71; i < 100; i++) marks.sample(i, i % 2 ? 10 : 90, 50, 3);
  assert.equal(marks.marks.length, 12);
});

test('a failed look leaves an empty log rather than trying again', async () => {
  let looks = 0;
  const marks = new MachineMarks({ probe: async () => (looks++, Promise.reject(new Error('no'))), changed: () => {}, window: 60, now: () => 0 });
  marks.sample(1, 0, 0, 0);
  marks.sample(2, 0, 0, 1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(marks.marks[0].procs, []);
  marks.sample(3, 0, 0, 2);
  assert.equal(looks, 1);
});

test('a pin lands on its reading in the graph, and its log line names the busiest', () => {
  const s = { history: [[1, 1], [2, 2], [3, 3]], seq: 10 } as MachineState;
  assert.equal(markIndex(s, 10), 2);
  assert.equal(markIndex(s, 8), 0);
  assert.equal(markIndex(s, 7), -1);
  const at = new Date(2026, 0, 1, 14, 2).getTime();
  assert.equal(
    markLine({ n: 2, seq: 9, at, kind: 'cpu', label: 'CPU 93%', procs: [{ name: 'node', cpu: 41.2, mem: 0 }, { name: 'chrome', cpu: 12, mem: 0 }] }, 3),
    '14:02 CPU 93% · node 41% · chrome 12%',
  );
  assert.equal(markLine({ n: 3, seq: 9, at, kind: 'mem', label: 'Memory 91%', procs: [{ name: 'Code', cpu: 0, mem: 1.5 * 2 ** 30 }] }), '14:02 Memory 91% · Code 1.5 GB');
  assert.equal(markLine({ n: 3, seq: 9, at, kind: 'mem', label: 'Memory 91%' }), '14:02 Memory 91% · …');
});

test('a GPU or disk swing pins nothing; a rise past a level does', () => {
  const marks = new MachineMarks({ probe: async () => [], changed: () => {}, window: 60 });
  marks.sample(1, 10, 10, 0, { gpu: 5, disk: 5 });
  marks.sample(2, 10, 10, 0, { gpu: 60, disk: 50 });
  marks.sample(3, 10, 10, 0, { gpu: 5, disk: 5 });
  assert.deepEqual(marks.marks.map((m) => m.label), []);
  marks.sample(4, 10, 10, 0, { gpu: 95, disk: 5 });
  assert.deepEqual(marks.marks.map((m) => [m.kind, m.label]), [['gpu', 'GPU 95%']]);
});

test('a doctor pin with the process it acted on keeps that one and is kept at once; without, it gets what was running', async () => {
  const kept: string[] = [];
  const marks = new MachineMarks({ probe: async () => [{ name: 'chrome', cpu: 20, mem: 1 }], changed: () => {}, window: 60, done: (m) => kept.push(`${m.label}: ${m.procs?.[0].name}`) });
  marks.note(1, '🩺 stopped node', 'give it a timeout', [{ name: 'node', pid: 7, cpu: 6, mem: 1 }]);
  assert.deepEqual(kept, ['🩺 stopped node: node']);
  marks.note(2, '🩺 lowered x');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(kept, ['🩺 stopped node: node', '🩺 lowered x: chrome']);
});
