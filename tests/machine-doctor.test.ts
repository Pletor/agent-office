import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Doctor, DOCTOR_BY, type DoctorDeps } from '../src/server/machine-doctor.js';
import { DoctorRules, type DoctorSample } from '../src/server/machine-doctor-rules.js';
import { officeProcs, procKey, treeOf, Watch } from '../src/server/machine-doctor-procs.js';
import type { ProcRow } from '../src/server/machine-telemetry.js';
import type { MachineState } from '../src/shared/protocol.js';

const GB = 2 ** 30;
const base = (at: number, over: Partial<DoctorSample> = {}): DoctorSample => ({ at, cpu: 10, mem: 40, ...over });

test('rules: a condition is a finding once it has held 30 s, and lets go only under its lower line', () => {
  const r = new DoctorRules();
  assert.deepEqual(r.step(base(0, { cpu: 95, procs: [{ name: 'node', cpu: 60, mem: 1 }] })), []);
  assert.deepEqual(r.step(base(25_000, { cpu: 92 })), []);
  const [f] = r.step(base(30_000, { cpu: 93, procs: [{ name: 'node', cpu: 60, mem: 1 }, { name: 'chrome', cpu: 20, mem: 1 }] }));
  assert.equal(f.kind, 'cpu');
  assert.equal(f.since, 0);
  assert.match(f.evidence, /CPU 93% · busiest: node 60%, chrome 20%/);
  // 85 is under the line but over the lower one: it holds.
  assert.equal(r.step(base(35_000, { cpu: 85 })).length, 1);
  assert.equal(r.step(base(40_000, { cpu: 70 })).length, 0);
  // Back over: it starts from scratch.
  assert.equal(r.step(base(45_000, { cpu: 95 })).length, 0);
});

test('rules: memory or commit, paging, VRAM, GPU and a busy disk with a queue; free space at once', () => {
  const r = new DoctorRules();
  const hot: Partial<DoctorSample> = {
    mem: 70, commitPct: 93, pagesPerSec: 3000,
    gpus: [{ name: 'RTX', util: 99, memUsed: 11.8 * GB, memTotal: 12 * GB }],
    disk: [{ name: '1 C:', busy: 99, queue: 4, readBps: 0, writeBps: 0 }, { name: '0 D:', busy: 99, queue: 0, readBps: 0, writeBps: 0 }],
    space: [{ id: 'C:', size: 1000 * GB, free: 8 * GB }, { id: 'D:', size: 1000 * GB, free: 500 * GB }],
  };
  assert.deepEqual(r.step(base(0, hot)).map((f) => `${f.kind}:${f.key}`), ['disk-space:C:']);
  const kinds = r.step(base(30_000, hot)).map((f) => `${f.kind}:${f.key}`);
  assert.deepEqual(kinds, ['memory:memory', 'paging:paging', 'vram:RTX', 'gpu:RTX', 'disk-busy:1 C:', 'disk-space:C:']);
});

/** A process: pid, parent, start; busy `core`% of a core. */
const p = (pid: number, ppid: number, created: number, core = 0, name = 'node'): ProcRow => ({ pid, ppid, name, created, core, mem: 100 });
const OFFICE = 1000;

test('ownership: the office’s tree by parent and start, a reused parent pid isn’t a parent, the guarded ones', () => {
  const procs = [
    p(4, 0, 0, 0, 'System'),
    p(OFFICE, 4, 10),
    p(1100, OFFICE, 20, 0, 'cmd'), // a shell worker's terminal
    p(1200, OFFICE, 21, 0, 'cmd'), // an agent worker's terminal (claude.cmd)
    p(1201, 1200, 22, 0, 'node'), //   its agent
    p(1202, 1201, 23, 0, 'bash'), //   a tool it runs
    p(1203, 1202, 24, 95, 'node'), //   npm test
    p(1101, 1100, 25, 99, 'node'), // a burner typed in the shell
    p(1300, OFFICE, 26, 0, 'powershell'), // a sampler
    p(2000, 4, 5, 99, 'chrome'), // not the office's
    p(2001, OFFICE, 2, 99, 'node'), // its parent pid is the office's, but it's older than the office: reused pid
  ];
  const remembered = new Map<string, string>();
  const owned = officeProcs(procs, { officePid: OFFICE, workers: [{ id: 'sh', pid: 1100, agent: false }, { id: 'ag', pid: 1200, agent: true }] }, remembered);
  const of = (pid: number) => [...owned.values()].find((o) => o.row.pid === pid);
  assert.equal(of(2000), undefined);
  assert.equal(of(2001), undefined);
  assert.equal(of(4), undefined);
  assert.match(of(OFFICE)!.guarded!, /office itself/);
  assert.match(of(1100)!.guarded!, /started by the office/);
  assert.match(of(1300)!.guarded!, /started by the office/);
  assert.match(of(1201)!.guarded!, /agent/);
  assert.equal(of(1202)!.guarded, undefined);
  assert.equal(of(1203)!.worker, 'ag');
  assert.equal(of(1101)!.worker, 'sh');
  assert.equal(of(1101)!.guarded, undefined);
  assert.equal(remembered.get(procKey(procs[6])), 'ag');

  // The agent's terminal is gone and the chain is broken: what was seen before is still the office's.
  const after = officeProcs([p(OFFICE, 4, 10), p(1203, 1202, 24, 95)], { officePid: OFFICE, workers: [] }, remembered);
  assert.equal([...after.values()].find((o) => o.row.pid === 1203)?.worker, 'ag');
  // A new process that took that pid is not.
  const reused = officeProcs([p(OFFICE, 4, 10), p(1203, 1202, 99, 95)], { officePid: OFFICE, workers: [] }, new Map(remembered));
  assert.equal([...reused.values()].find((o) => o.row.pid === 1203), undefined);
});

test('a tree to stop: children before parents, guarded ones left out', () => {
  const procs = [p(OFFICE, 4, 10), p(1100, OFFICE, 20, 0, 'cmd'), p(1101, 1100, 21), p(1102, 1101, 22), p(1103, 1101, 23)];
  const owned = officeProcs(procs, { officePid: OFFICE, workers: [{ id: 'sh', pid: 1100, agent: false }] }, new Map());
  const root = (pid: number) => [...owned.values()].find((o) => o.row.pid === pid)!;
  assert.deepEqual(treeOf(root(1101), owned).map((r) => r.pid), [1102, 1103, 1101]);
  assert.deepEqual(treeOf(root(1100), owned).map((r) => r.pid), [1102, 1103, 1101]);
});

test('watch: a runaway busy at every reading for the whole time, stoppable only when the office’s; an orphan once its worker has been gone a while', () => {
  const w = new Watch({ core: 90, runawayMs: 60_000, orphanMs: 30_000 });
  const step = (core: number, now: number) => {
    const all = [p(OFFICE, 4, 10), p(1100, OFFICE, 20, 0, 'cmd'), p(1101, 1100, 21, core), p(2000, 4, 5, core, 'chrome')];
    return w.step(all, officeProcs(all, { officePid: OFFICE, workers: [{ id: 'sh', pid: 1100, agent: false }] }, new Map()), new Set(['sh']), now);
  };
  assert.deepEqual(step(95, 0), []);
  assert.deepEqual(step(95, 45_000), []);
  // One quiet reading starts it over.
  assert.deepEqual(step(10, 50_000), []);
  // A dip under the line isn't quiet, but the average must stay over it.
  const dip = new Watch({ core: 80, floor: 50, runawayMs: 60_000, orphanMs: 30_000 });
  const at = (core: number, now: number) => dip.step([p(2000, 4, 5, core, 'chrome')], new Map(), new Set(), now);
  at(95, 0);
  at(60, 30_000);
  assert.equal(at(95, 60_000).length, 1, '83% on average');
  const low = new Watch({ core: 80, floor: 50, runawayMs: 60_000, orphanMs: 30_000 });
  low.step([p(2000, 4, 5, 60, 'chrome')], new Map(), new Set(), 0);
  assert.equal(low.step([p(2000, 4, 5, 60, 'chrome')], new Map(), new Set(), 60_000).length, 0, '60% on average is no runaway');
  assert.deepEqual(step(95, 60_000), []);
  const v = step(95, 120_000);
  assert.deepEqual(v.map((x) => [x.kind, x.row.pid, x.stoppable, x.since]), [['runaway', 1101, true, 60_000], ['runaway', 2000, false, 60_000]]);
  // The worker went home; its leftover is still running.
  const remembered = new Map<string, string>();
  officeProcs([p(OFFICE, 4, 10), p(1100, OFFICE, 20, 0, 'cmd'), p(1101, 1100, 21)], { officePid: OFFICE, workers: [{ id: 'sh', pid: 1100, agent: false }] }, remembered);
  const all = [p(OFFICE, 4, 10), p(1101, 1100, 21)];
  const left = () => officeProcs(all, { officePid: OFFICE, workers: [] }, remembered);
  const o = new Watch({ core: 90, runawayMs: 60_000, orphanMs: 30_000 });
  assert.deepEqual(o.step(all, left(), new Set(), 0), []);
  assert.deepEqual(o.step(all, left(), new Set(), 30_000).map((x) => [x.kind, x.stoppable]), [['orphan', true]]);
});

/** A doctor with fakes: what it queued, stopped, toasted and pinned. */
function harness(over: Partial<DoctorDeps> = {}, env: NodeJS.ProcessEnv = {}) {
  let now = 0;
  const log = { queued: [] as { prompt: string; owner?: string }[], stopped: [] as number[], lowered: [] as number[], toasts: [] as string[], pins: [] as string[], open: undefined as string | undefined };
  const d = new Doctor({
    who: () => ({ officePid: OFFICE, workers: [{ id: 'sh', pid: 1100, agent: false }] }),
    queue: (prompt, _title, owner) => {
      log.queued.push({ prompt, owner });
      log.open = 'queued';
      return undefined;
    },
    openTask: () => log.open,
    toast: (t) => log.toasts.push(t),
    pin: (l) => log.pins.push(l),
    changed: () => {},
    act: async (rows, action) => {
      (action === 'stop' ? log.stopped : log.lowered).push(...rows.map((r) => r.pid));
      return rows.map(() => 'done' as const);
    },
    worker: (id) => (id === 'sh' ? { worker: 'Ann', floor: 'agent-office', task: 'Fix login' } : undefined),
    now: () => now,
    env,
    ...over,
  });
  const machine = (memPct = 40): MachineState => ({ cpu: 95, cores: 16, memUsed: memPct * 0.64 * GB, memTotal: 64 * GB, history: [], workers: 1 });
  return { d, log, machine, at: (t: number) => (now = t) };
}

const tick = () => new Promise((r) => setImmediate(r));
const READING = { cores: 16, threads: 16, workers: 1, cmds: new Map([[1101, 'node C:/x/npm/bin/npm-cli.js test']]), gpu: new Map<number, number>() };

test('doctor: turns the office’s busy process down after 2 min, stops it with what it started after 10, says where it came from; never the guarded or anyone else', async () => {
  const { d, log, at } = harness();
  // Once it's turned down on a busy machine it gets only 30-45% of a core: that mustn't reset its clock.
  const procs = (core: number, mine: number) => [p(OFFICE, 4, 10, core), p(1100, OFFICE, 20, core, 'cmd'), p(1101, 1100, 21, mine), p(1102, 1101, 22, 0), p(2000, 4, 5, core, 'chrome')];
  for (let t = 0, i = 0; t <= 11 * 60_000; t += 15_000, i++) {
    at(t);
    d.procs(procs(99, log.lowered.length ? (i % 2 ? 30 : 45) : 99), READING);
    await tick();
  }
  assert.deepEqual(log.lowered, [1101]);
  assert.deepEqual(log.stopped, [1102, 1101]);
  const [lowered, stopped] = d.state().actions;
  assert.match(lowered.text, /^Lowered node \(pid 1101\) to Below normal priority: busy for 2 min/);
  assert.match(stopped.text, /Stopped node \(pid 1101, .*\) and 1 process it started: it kept \d+% of a core busy for 10 min · node \(pid 1101\) · npm test · Ann on agent-office, task "Fix login" · under cmd/);
  assert.deepEqual(log.pins, ['🩺 lowered node', '🩺 stopped node']);
  assert.equal(log.toasts.length, 2);
  // chrome isn't the office's: reported with advice, never stopped.
  const chrome = d.state().findings.find((f) => f.key === '2000');
  assert.match(chrome!.evidence, /chrome \(pid 2000, not the office’s\) has kept 99% of a core busy/);
  assert.match(chrome!.advice, /only stops the office’s own/);
  // Nor is the office itself, or a worker's terminal.
  assert.match(d.state().findings.find((f) => f.key === String(OFFICE))!.evidence, /the office itself/);
  assert.match(d.state().findings.find((f) => f.key === '1100')!.evidence, /started by the office/);
});

test('doctor: with auto-actions off it only says so', async () => {
  const { d, log, at } = harness({}, { AGENT_OFFICE_DOCTOR: 'off' });
  for (let t = 0; t <= 11 * 60_000; t += 15_000) {
    at(t);
    d.procs([p(OFFICE, 4, 10), p(1100, OFFICE, 20, 0, 'cmd'), p(1101, 1100, 21, 99)], READING);
    await tick();
  }
  assert.deepEqual(log.stopped, []);
  assert.equal(d.state().findings[0]?.kind, 'runaway');
  assert.match(d.state().findings[0].advice, /AGENT_OFFICE_DOCTOR/);
});

test('doctor: by default a lasting problem queues no worker by itself', () => {
  const { d, log, at, machine } = harness();
  for (let t = 0; t <= 40 * 60_000; t += 5_000) {
    at(t);
    d.sample(base(t, { cpu: 97, procs: [{ name: 'chrome', cpu: 80, mem: GB }] }), () => machine());
  }
  assert.equal(log.queued.length, 0);
  assert.equal(d.state().escalate, false);
});

test('doctor (ESCALATE=on): a problem that lasts 5 min goes to a worker once, not again within 30 min; not while memory is full', () => {
  const on = { AGENT_OFFICE_DOCTOR_ESCALATE: 'on' };
  const { d, log, at, machine } = harness({}, on);
  const hot = (t: number, cpu = 97) => {
    at(t);
    d.sample(base(t, { cpu, procs: [{ name: 'chrome', cpu: 80, mem: GB }] }), () => machine());
  };
  for (let t = 0; t < 5 * 60_000; t += 5_000) hot(t);
  assert.equal(log.queued.length, 0);
  hot(5 * 60_000);
  assert.equal(log.queued.length, 1);
  assert.match(log.queued[0].prompt, /CPU 95%/);
  assert.match(log.queued[0].prompt, /chrome 80%/);
  assert.match(log.queued[0].prompt, /ONLY the office’s processes listed above/);
  assert.equal(log.queued[0].owner, undefined);
  assert.equal(d.state().actions[0].kind, 'escalated');
  // The task is done, the problem goes and comes back within 30 min: no new task.
  log.open = undefined;
  hot(6 * 60_000, 10);
  for (let t = 7 * 60_000; t <= 20 * 60_000; t += 5_000) hot(t);
  assert.equal(log.queued.length, 1);
  // After 30 min it may go again.
  for (let t = 20 * 60_000; t <= 36 * 60_000; t += 5_000) hot(t);
  assert.equal(log.queued.length, 2);

  const full = harness({}, on);
  for (let t = 0; t <= 6 * 60_000; t += 5_000) {
    full.at(t);
    full.d.sample(base(t, { mem: 95 }), () => full.machine(95));
  }
  assert.equal(full.log.queued.length, 0);
  assert.match(full.d.state().actions[0].text, /memory is too full for another worker/);
  assert.equal(full.d.state().actions.length, 1, 'refused once per time it happens');
});

test('doctor: "Ask the doctor" queues with the asker’s account, or says why not', () => {
  const { d, log, machine } = harness();
  assert.equal(d.ask('Ann', 'acc1', machine()), undefined);
  assert.equal(log.queued[0].owner, 'acc1');
  assert.match(log.queued[0].prompt, /someone asked for a check-up/);
  assert.match(d.state().actions[0].text, /Ann asked a worker/);
  assert.match(d.ask('Ann', 'acc1', machine())!, /already on the queue/);
  log.open = undefined;
  assert.match(d.ask('Ann', 'acc1', machine(96))!, /memory is too full/);
  assert.equal(d.state().task, undefined);
  assert.equal(DOCTOR_BY, '🩺 Machine doctor');
});

test('on Windows: lowers and stops a real process only while its pid still has that name and start', { skip: process.platform !== 'win32' }, async () => {
  const { spawn, execFileSync } = await import('node:child_process');
  const { actVerified } = await import('../src/server/machine-doctor-act.js');
  const c = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 1500));
    const created = Number(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter "IDProcess=${c.pid}").ElapsedTime`]).toString().trim());
    const row = { pid: c.pid!, ppid: 0, name: 'node', created, core: 0, mem: 0 };
    assert.deepEqual(await actVerified([{ ...row, created: created - 3600e7 }, { ...row, name: 'chrome' }], 'stop'), ['mismatch', 'mismatch']);
    assert.deepEqual(await actVerified([row], 'lower'), ['done']);
    assert.equal(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${c.pid}).PriorityClass`]).toString().trim(), 'BelowNormal');
    const exited = new Promise((r) => c.once('exit', r));
    assert.deepEqual(await actVerified([row], 'stop'), ['done']);
    await Promise.race([exited, new Promise((_, no) => setTimeout(() => no(new Error('still running 10 s after it was stopped')), 10_000))]);
  } finally {
    c.kill();
  }
});
