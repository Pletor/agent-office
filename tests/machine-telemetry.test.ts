import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { cookLinux, cookProcs, cookWinBase, engineUse, gpuProcs, mergeGpus, parseDiskstats, parseEngine, parseNetDev, parseNvidia, type WinFrame } from '../src/server/machine-telemetry.js';
import { LineChild } from '../src/server/machine-samplers.js';
import { doctorLine, fmtRate, hwLine } from '../src/shared/machine.js';
import type { MachineState } from '../src/shared/protocol.js';

const GB = 2 ** 30;
const S = 1e7; // a second in 100 ns

test('nvidia-smi: one card a line, MiB to bytes, [N/A] left out', () => {
  assert.deepEqual(parseNvidia('0, NVIDIA GeForce RTX 4070 SUPER, 22, 24, 2887, 12282, 34, 26.50, 220.00, 420, 32'), {
    index: 0, name: 'NVIDIA GeForce RTX 4070 SUPER', util: 22, memUsed: 2887 * 2 ** 20, memTotal: 12282 * 2 ** 20, temp: 34, power: 27, powerLimit: 220, fan: 32,
  });
  const laptop = parseNvidia('1, RTX 3050 Laptop, 5, 1, 100, 4096, 50, [N/A], [N/A], 300, [N/A]');
  assert.equal(laptop?.fan, undefined);
  assert.equal(laptop?.power, undefined);
  assert.equal(parseNvidia('NVIDIA-SMI has failed'), undefined);
});

test('GPU engines: per pid and per adapter, engine types added up, then the busiest type', () => {
  assert.deepEqual(parseEngine('pid_33988_luid_0x00000000_0x00014305_phys_0_eng_0_engtype_3D'), { pid: 33988, luid: '0x00014305', type: '3D' });
  assert.deepEqual(parseEngine('pid_5_luid_0x00000000_0x00014305_phys_0'), { pid: 5, luid: '0x00014305', type: '' });
  const eng: WinFrame['eng'] = [10 * S, [
    ['pid_1_luid_0x0_0xA_phys_0_eng_0_engtype_3D', 3 * S],
    ['pid_1_luid_0x0_0xA_phys_0_eng_1_engtype_3D', 2 * S],
    ['pid_1_luid_0x0_0xA_phys_0_eng_5_engtype_Copy', 1 * S],
    ['pid_2_luid_0x0_0xB_phys_0_eng_0_engtype_3D', 20 * S], // more than the time: capped
    ['garbage', 5],
  ]];
  const { byPid, byLuid } = engineUse(eng);
  assert.equal(byPid.get(1), 50);
  assert.equal(byPid.get(2), 100);
  assert.equal(byLuid.get('0xa'), 50);
  assert.deepEqual(engineUse(undefined).byPid.size, 0);
});

test('processes: CPU per core from processor time between readings; a reused pid starts at 0', () => {
  const prev: WinFrame = { t: 0, procs: [[10, 1, 'node', 0, 100, 5], [11, 1, 'git', 0, 100, 5]] };
  const cur: WinFrame = { t: 15 * S, procs: [[10, 1, 'node#2', 15 * S, 100, 7], [11, 1, 'git', 15 * S, 999, 5]] };
  assert.deepEqual(cookProcs(prev, cur), [
    { pid: 10, ppid: 1, name: 'node', created: 100, mem: 7, core: 100 },
    { pid: 11, ppid: 1, name: 'git', created: 999, mem: 5, core: 0 },
  ]);
  assert.equal(cookProcs(undefined, cur)[0].core, 0);
});

test('disks, network and memory: rates between readings, busy from idle time, commit from bytes', () => {
  const a: WinFrame = { t: 0, mem: [50, 100, 10, 1000], disk: [['0 C:', 0, 0, 0, 0]], net: [[0, 0, 1e9], [100, 100, 0]] };
  const b: WinFrame = { t: 5 * S, mem: [91, 100, 10, 6000], disk: [['0 C:', 0.5 * S, 3, 5e6, 1e6]], net: [[5e6, 1e6, 1e9], [100, 100, 0]] };
  assert.deepEqual(cookWinBase(a, b), {
    memory: { commitPct: 91, pagesPerSec: 1000 },
    disk: [{ name: '0 C:', busy: 90, queue: 3, readBps: 1e6, writeBps: 2e5 }],
    net: { rxBps: 1e6, txBps: 2e5 },
  });
  // The first reading has nothing to compare with; a counter going backwards is no rate.
  assert.deepEqual(cookWinBase(undefined, a).disk, [{ name: '0 C:', busy: 0, queue: 0, readBps: 0, writeBps: 0 }]);
  assert.equal(cookWinBase(b, { ...a, t: 10 * S }).memory?.pagesPerSec, 0);
});

test('GPUs: NVIDIA from nvidia-smi, plus the integrated one from the counters, matched by video memory', () => {
  const nv = [{ name: 'NVIDIA RTX', util: 20, memUsed: 3 * GB, memTotal: 12 * GB }];
  const vram: WinFrame['vram'] = [['luid_0x0_0xA_phys_0', 0.1 * GB, 0.5 * GB], ['luid_0x0_0xB_phys_0', 2.9 * GB, 0.1 * GB], ['luid_0x0_0xC_phys_0', 0, 8192]];
  const gpus = mergeGpus(nv, vram, new Map([['0xa', 12]]), ['NVIDIA GeForce RTX', 'AMD Radeon(TM) Graphics']);
  assert.deepEqual(gpus[1], { name: 'AMD Radeon(TM) Graphics', util: 12, memUsed: 0.6 * GB });
  assert.equal(gpus.length, 2);
  // Only NVIDIA cards, or no counters: just nvidia-smi's.
  assert.deepEqual(mergeGpus(nv, vram, new Map(), ['NVIDIA GeForce RTX']), nv);
  assert.deepEqual(mergeGpus([], undefined, new Map(), ['AMD Radeon']), []);
});

test('programs on the GPU: by name, engine use and video memory added up, busiest first', () => {
  const names = new Map([[1, 'chrome'], [2, 'chrome'], [3, 'ollama']]);
  const gpm: WinFrame['gpm'] = [['pid_3_luid_0x0_0xB_phys_0', 6 * GB], ['pid_9_luid_0x0_0xB_phys_0', 1024]];
  assert.deepEqual(gpuProcs(new Map([[1, 10], [2, 15], [3, 0]]), gpm, names), [
    { name: 'chrome', util: 25, mem: 0 },
    { name: 'ollama', util: 0, mem: 6 * GB },
  ]);
});

test('Linux: /proc disks, network, commit and major faults', () => {
  const disk0 = '   8       0 sda 100 0 1000 0 50 0 2000 0 0 1000 0\n   8       1 sda1 1 0 1 0 1 0 1 0 0 1 0\n   7       0 loop0 1 0 1 0 1 0 1 0 0 1 0';
  const disk1 = '   8       0 sda 100 0 3000 0 50 0 2000 0 2 5500 0';
  assert.deepEqual(parseDiskstats(disk0), [['sda', 1000, 2000, 1000, 0]]);
  assert.deepEqual(parseNetDev('Inter-|\n face |\n    lo: 999 1 0 0 0 0 0 0 999 1\n  eth0: 1000 5 0 0 0 0 0 0 200 3 0 0 0 0 0 0\n'), [1000, 200]);
  const a = { at: 0, meminfo: 'CommitLimit:    1000 kB\nCommitted_AS:    500 kB', vmstat: 'pgmajfault 10', diskstats: disk0, netdev: 'eth0: 0 0 0 0 0 0 0 0 0 0' };
  const b = { at: 5000, meminfo: 'CommitLimit:    1000 kB\nCommitted_AS:    950 kB', vmstat: 'pgmajfault 5010', diskstats: disk1, netdev: 'eth0: 5000 0 0 0 0 0 0 0 500 0' };
  assert.deepEqual(cookLinux(a, b), { memory: { commitPct: 95, pagesPerSec: 1000 }, disk: [{ name: 'sda', busy: 90, queue: 2, readBps: 400 * 512, writeBps: 0 }], net: { rxBps: 1000, txBps: 100 } });
});

test('the wall line: busiest disk, network, paging; the doctor in green, amber or red', () => {
  const s = { cpu: 0, cores: 1, memUsed: 0, memTotal: 1, history: [], workers: 0, disk: [{ name: '0 D:', busy: 2, queue: 0, readBps: 0, writeBps: 0 }, { name: '1 C: P:', busy: 95, queue: 3, readBps: 0, writeBps: 0 }], net: { rxBps: 1_200_000, txBps: 40_000 }, memory: { commitPct: 61, pagesPerSec: 12 } } as MachineState;
  assert.equal(hwLine(s), '💽 C: P: 95% (3 waiting) · 🌐 ↓ 1.2 MB/s ↑ 40 kB/s · 📄 12 faults/s · commit 61%');
  assert.equal(fmtRate(512), '512 B/s');
  assert.equal(doctorLine(s), undefined);
  const doc = (severity: 'warn' | 'critical') => ({ ...s, doctor: { auto: true, escalate: true, actions: [], findings: [{ kind: 'cpu' as const, key: 'cpu', severity, since: 0, evidence: '', advice: '' }] } });
  assert.deepEqual(doctorLine(doc('warn')), { text: '🩺 1 problem', color: '#ffd166' });
  assert.equal(doctorLine(doc('critical'))?.color, '#ef476f');
});

/** A fake child process: its stdout, and an exit we trigger. */
function fakeSpawn() {
  const kids: (EventEmitter & { stdout: PassThrough; pid: number; killed: boolean; kill(): void })[] = [];
  const spawn = (() => {
    const c = Object.assign(new EventEmitter(), { stdout: new PassThrough(), pid: 100 + kids.length, killed: false, kill() { c.killed = true; } });
    kids.push(c);
    return c;
  }) as unknown as typeof import('node:child_process').spawn;
  return { kids, spawn };
}

test('a sampler that ends is started again, later each time; stopping kills it and starts nothing more', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { kids, spawn } = fakeSpawn();
  const lines: string[] = [];
  const c = new LineChild('x', [], (l) => lines.push(l), spawn);
  c.start();
  kids[0].stdout.write('hello\n');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(lines, ['hello']);
  kids[0].emit('close');
  t.mock.timers.tick(4_999);
  assert.equal(kids.length, 1);
  t.mock.timers.tick(1);
  assert.equal(kids.length, 2);
  kids[1].emit('close');
  t.mock.timers.tick(9_999);
  assert.equal(kids.length, 2, 'the second wait is longer');
  t.mock.timers.tick(1);
  assert.equal(kids.length, 3);
  c.stop();
  assert.equal(kids[2].killed, true);
  kids[2].emit('close');
  t.mock.timers.tick(600_000);
  assert.equal(kids.length, 3);
});

test('a sampler that isn’t installed (no nvidia-smi) is not tried again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { kids, spawn } = fakeSpawn();
  new LineChild('nvidia-smi', [], () => {}, spawn).start();
  kids[0].emit('error', Object.assign(new Error('nope'), { code: 'ENOENT' }));
  kids[0].emit('close');
  t.mock.timers.tick(600_000);
  assert.equal(kids.length, 1);
});
