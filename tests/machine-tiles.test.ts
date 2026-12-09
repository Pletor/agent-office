import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listWindow, tilesOf } from '../src/client/features/machine/tiles.js';
import type { MachineState } from '../src/shared/protocol.js';

const GB = 2 ** 30;
const base: MachineState = { seq: 1, cpu: 42, memUsed: 30 * GB, memTotal: 32 * GB, cores: 16, workers: 1, history: [[10, 50], [42, 94]] } as MachineState;

test('tiles: CPU, each GPU, RAM, disks and network, coloured by how full; the key changes only with what they show', () => {
  const s: MachineState = {
    ...base,
    gpus: [{ name: 'RTX', util: 20, memUsed: 11.5 * GB, memTotal: 12 * GB }],
    gpuHistory: [[5, 90], [20, 96]],
    disk: [{ name: 'C:', busy: 12, queue: 0, readBps: 0, writeBps: 0 }],
    net: { rxBps: 1000, txBps: 500 },
    ioHistory: [[3, 10, 5], [12, 1000, 500]],
    spec: { cpu: 'x', threads: 16, mem: 32 * GB, os: 'w', disks: [{ id: 'H:', size: 100 * GB, free: 3 * GB }] },
  } as MachineState;
  const t = tilesOf(s);
  assert.deepEqual(t.map((x) => x.id), ['cpu', 'gpu0', 'ram', 'disk', 'net']);
  assert.deepEqual(t.map((x) => x.level), ['ok', 'full', 'full', 'busy', 'ok']);
  assert.deepEqual(t[1].under, [90, 96]);
  assert.match(t[3].sub, /low space: H:/);
  assert.deepEqual(t[4].series, [15, 1500]);
  assert.equal(tilesOf(s)[0].key, t[0].key);
  assert.notEqual(tilesOf({ ...s, cpu: 43 })[0].key, t[0].key);
  assert.deepEqual(tilesOf(base).map((x) => x.id), ['cpu', 'ram']);
});

test('a virtual list draws the rows in view and a few either side', () => {
  assert.deepEqual(listWindow(0, 400, 50, 1000), { from: 0, to: 14 });
  assert.deepEqual(listWindow(10_000, 400, 50, 1000), { from: 194, to: 214 });
  assert.deepEqual(listWindow(49_800, 400, 50, 1000), { from: 990, to: 1000 });
  assert.deepEqual(listWindow(0, 400, 50, 0), { from: 0, to: 0 });
});
