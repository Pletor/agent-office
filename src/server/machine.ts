import { execFile } from 'node:child_process';
import { readFileSync, statfs, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MachineGpu, MachineProc, MachineSpec, MachineState } from '../shared/protocol.js';
import type { Doctor } from './machine-doctor.js';
import type { DoctorSample } from './machine-doctor-rules.js';
import { MarkHistory } from './machine-history.js';
import { MachineMarks } from './machine-marks.js';
import { PowerMeter, raplWatts } from './machine-power.js';
import { grouped, probeProcs, probeSpec } from './machine-probe.js';
import { Samplers } from './machine-samplers.js';
import { tell } from './machine-story.js';
import { cookLinux, cookProcs, cookWinBase, engineUse, gpuProcs, mergeGpus, type Hardware, type LinuxRead, type ProcRow, type WinFrame } from './machine-telemetry.js';

/** How often the CPU and memory are read. */
const SAMPLE_MS = 5_000;
/** How many readings the wall monitor graphs: the last five minutes. */
const HISTORY = 60;
/** Memory this full, or the CPU this busy over the last CPU_WINDOW readings (30 s), is a machine under pressure. */
const MEM_PRESSURE = 90;
const CPU_PRESSURE = 90;
const CPU_WINDOW = 6;
/** The highest worker limit there is: past this it isn't a limit. */
export const MAX_WORKER_LIMIT = 500;

/** What hiring asks of the office's machine: whether it can take one more worker. */
export interface Capacity {
  /** Why the office can't take another worker (it's at its worker limit), if it can't. */
  full(): string | undefined;
  /** How many more workers it has room for: Infinity with no limit, below 0 once it's over. */
  room(): number;
}

interface Saved {
  limit: number;
  by: string;
  at: number;
}

/** A worker limit as given: a whole number from 1 to MAX_WORKER_LIMIT, or undefined when it isn't one. */
export function parseWorkerLimit(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v.trim()) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_WORKER_LIMIT ? n : undefined;
}

/** Every core's busy and idle time so far; two of these a few seconds apart give how busy it was. */
function cpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
  }
  return { idle, total };
}

/**
 * Memory the machine can still hand out, in bytes. On Linux os.freemem() is MemAvailable and on
 * Windows the available physical memory, but on macOS it counts only pages that were never used: a
 * few hundred MB on a Mac with half its memory to spare. There the kernel's own "memory free" level
 * (what `memory_pressure` prints) is the honest figure.
 */
function availableMemory(): Promise<number> {
  if (process.platform !== 'darwin') return Promise.resolve(os.freemem());
  return new Promise((resolve) => {
    execFile('sysctl', ['-n', 'kern.memorystatus_level'], { timeout: 2000 }, (err, out) => {
      const level = Number(String(out).trim());
      resolve(!err && Number.isFinite(level) && level >= 0 && level <= 100 ? (os.totalmem() * level) / 100 : os.freemem());
    });
  });
}

/**
 * The machine the office runs on: how busy its CPU and memory are (for the monitor on the wall, and
 * a warning before hiring while it's under pressure), and the most workers the office runs at once,
 * across every floor. That limit comes from --max-workers, or from ⚙️ Settings (kept in
 * .agent-office/machine.json), which can lower it but never raise it past --max-workers.
 */
export class Machine implements Capacity {
  private saved?: Saved;
  private path: string;
  private timer?: NodeJS.Timeout;
  private last = cpuTimes();
  private cpu = 0;
  private memUsed = 0;
  private history: [number, number][] = [];
  /** The worker count everyone was last told. */
  private told = -1;
  /** The newest reading's number (MachineState.seq). */
  private seq = 0;
  private marks: MachineMarks;
  private spec?: MachineSpec;
  /** The doctor, once the floors it hands work to are open (see office/doctor.ts). */
  doctor?: Doctor;
  private samplers = new Samplers({ nvidia: (g) => (this.nvidia = g), win: (f) => this.onWin(f), linux: (r) => this.onLinux(r) });
  private nvidia: MachineGpu[] = [];
  private hw: Hardware = {};
  private gpuHistory: [number, number][] = [];
  /** The last Windows readings: any (for disks, network, memory), with engines, with processes. */
  private win?: WinFrame;
  private winEng?: WinFrame;
  private winProcs?: WinFrame;
  private linux?: LinuxRead;
  /** The last process reading, every process with its story (see machine-story.ts). */
  private procs?: { at: number; rows: ProcRow[]; told: MachineProc[] };
  /** The busiest processes' command lines by pid: only for the kind of work, never sent on. */
  private cmds = new Map<number, string>();
  private gpuByPid = new Map<number, number>();
  private ioHistory: [number, number, number][] = [];
  /** Every section's marks, up to 1000 each, kept across restarts. */
  readonly marksLog: MarkHistory;
  private space?: DoctorSample['space'];
  /** The CPU package's last energy reading, and its watts since the one before. */
  private rapl?: [number, number];
  private cpuWatts?: number;
  private power = new PowerMeter();

  constructor(
    dataDir: string,
    /** --max-workers. */
    private ceiling: number | undefined,
    /** How many workers the office has now, on every floor. */
    private count: () => number,
    private onState: (state: MachineState) => void,
    /** What's running on the machine, for the monitor's pins; by default the Windows sampler's last look, or a look of its own. */
    probe?: () => Promise<MachineProc[]>,
  ) {
    probe ??= () => Promise.resolve(this.procsNow() ?? probeProcs());
    this.marksLog = new MarkHistory(dataDir);
    this.marks = new MachineMarks({ probe, changed: () => this.emit(), window: HISTORY, done: (m) => this.marksLog.add(m) });
    this.path = path.join(dataDir, 'machine.json');
    this.restore();
    this.memUsed = os.totalmem() - os.freemem();
  }

  start() {
    // The memory now; the CPU takes two readings a while apart.
    this.last = cpuTimes();
    void this.sample(false);
    this.timer = setInterval(() => void this.sample(), SAMPLE_MS);
    this.timer.unref();
    this.samplers.start();
    void probeSpec().then((spec) => {
      this.spec = spec;
      this.emit();
    });
  }

  stop() {
    clearInterval(this.timer);
    this.samplers.stop();
  }

  /** A pin on the monitor for something the doctor did. */
  pin(label: string, advice?: string, procs?: MachineProc[]) {
    this.marks.note(this.seq, label, advice, procs);
    this.emit();
  }

  /** Everyone hears the state again (the doctor's changed). */
  changed() {
    this.emit();
  }

  /** The samplers' processes, which the doctor never stops. */
  samplerPids(): number[] {
    return this.samplers.pids();
  }

  /** Every program by name, with the busiest one's story, from the Windows sampler's last look at the processes while it's recent. */
  private procsNow(): MachineProc[] | undefined {
    if (!this.procs || Date.now() - this.procs.at > 60_000) return undefined;
    return grouped(this.procs.told);
  }

  private onWin(f: WinFrame) {
    Object.assign(this.hw, cookWinBase(this.win, f));
    this.win = f;
    if (f.rapl) {
      this.cpuWatts = raplWatts(this.rapl, f.rapl) ?? this.cpuWatts;
      this.rapl = f.rapl;
    }
    if (f.eng) this.winEng = f;
    if (f.eng) this.gpuByPid = engineUse(f.eng).byPid;
    if (f.procs) {
      const rows = cookProcs(this.winProcs, f);
      this.winProcs = f;
      if (f.cmd) this.cmds = new Map(f.cmd);
      const cores = Math.max(1, os.cpus().length);
      const ctx = { cores, threads: cores, workers: this.count(), cmds: this.cmds, gpu: this.gpuByPid };
      const told = this.doctor ? this.doctor.procs(rows, ctx) : tell(rows, { ...ctx, now: Date.now() });
      this.procs = { at: Date.now(), rows, told };
    }
    if (f.eng || f.gpm) {
      const names = new Map((this.procs?.rows ?? []).map((r) => [r.pid, r.name]));
      this.hw.gpuProcs = gpuProcs(this.gpuByPid, f.gpm ?? this.winEng?.gpm, names);
    }
  }

  private onLinux(r: LinuxRead) {
    Object.assign(this.hw, cookLinux(this.linux, r));
    this.linux = r;
  }

  /** Free space on each fixed drive (statfs, no program started), for the doctor. */
  private readSpace() {
    const ids = process.platform === 'win32' ? (this.spec?.disks ?? []).map((d) => d.id) : ['/'];
    const out: NonNullable<DoctorSample['space']> = [];
    let left = ids.length;
    for (const id of ids) {
      statfs(process.platform === 'win32' ? `${id}/` : id, (err, st) => {
        if (!err) out.push({ id, size: st.blocks * st.bsize, free: st.bavail * st.bsize });
        if (--left === 0) this.space = out.sort((a, b) => a.id.localeCompare(b.id));
      });
    }
  }

  /** The most workers the office takes, or undefined for no limit. */
  get limit(): number | undefined {
    const set = this.saved?.limit;
    if (set === undefined) return this.ceiling;
    return this.ceiling === undefined ? set : Math.min(set, this.ceiling);
  }

  room(): number {
    const limit = this.limit;
    return limit === undefined ? Infinity : limit - this.count();
  }

  full(): string | undefined {
    const limit = this.limit;
    if (limit === undefined || this.count() < limit) return undefined;
    return `The office is at its limit of ${limit} worker${limit === 1 ? '' : 's'} on this machine — send one home before hiring another`;
  }

  state(): MachineState {
    const memTotal = os.totalmem();
    const power = this.power.state();
    return {
      cpu: this.cpu,
      cores: os.cpus().length,
      memUsed: this.memUsed,
      memTotal,
      history: this.history.slice(),
      pressure: this.pressure(memTotal),
      workers: this.count(),
      limit: this.limit,
      ceiling: this.ceiling,
      set: this.saved && { ...this.saved },
      seq: this.seq,
      marks: this.marks.marks.map((m) => ({ ...m })),
      spec: this.spec,
      ...(this.hw.gpus?.length ? { gpus: this.hw.gpus, gpuHistory: this.gpuHistory.slice() } : {}),
      ...(this.hw.gpuProcs ? { gpuProcs: this.hw.gpuProcs } : {}),
      ...(this.hw.disk ? { disk: this.hw.disk } : {}),
      ...(this.hw.net ? { net: this.hw.net } : {}),
      ...(this.hw.memory ? { memory: this.hw.memory } : {}),
      ...(this.ioHistory.length ? { ioHistory: this.ioHistory.slice() } : {}),
      ...(this.doctor ? { doctor: this.doctor.state() } : {}),
      ...(power ? { power } : {}),
    };
  }

  /** Sets the limit from ⚙️ Settings (undefined takes it off). Returns why it can't, if it can't. */
  setLimit(limit: number | undefined, by: string): string | undefined {
    if (limit !== undefined && this.ceiling !== undefined && limit > this.ceiling) {
      return `The office was started with --max-workers ${this.ceiling}, so the limit can't go above ${this.ceiling}`;
    }
    this.saved = limit === undefined ? undefined : { limit, by, at: Date.now() };
    this.persist();
    this.emit();
    return undefined;
  }

  /** A worker came, went or changed: when that moved the count, everyone hears the new one. */
  workersChanged() {
    if (this.count() !== this.told) this.emit();
  }

  private pressure(memTotal: number): string | undefined {
    const why: string[] = [];
    const mem = memTotal ? Math.round((this.memUsed / memTotal) * 100) : 0;
    if (mem >= MEM_PRESSURE) why.push(`memory is ${mem}% used`);
    // Busy for a while, not a single build step.
    const recent = this.history.slice(-CPU_WINDOW);
    if (recent.length === CPU_WINDOW) {
      const cpu = Math.round(recent.reduce((n, [c]) => n + c, 0) / recent.length);
      if (cpu >= CPU_PRESSURE) why.push(`the CPU has been ${cpu}% busy for the last ${(CPU_WINDOW * SAMPLE_MS) / 1000} seconds`);
    }
    return why.length ? why.join(' and ') : undefined;
  }

  private async sample(cpu = true) {
    if (cpu) {
      const now = cpuTimes();
      const total = now.total - this.last.total;
      if (total > 0) this.cpu = Math.max(0, Math.min(100, Math.round((1 - (now.idle - this.last.idle) / total) * 100)));
      this.last = now;
    }
    const memTotal = os.totalmem();
    this.memUsed = Math.max(0, memTotal - (await availableMemory()));
    if (cpu) {
      const mem = memTotal ? Math.round((this.memUsed / memTotal) * 100) : 0;
      this.history.push([this.cpu, mem]);
      if (this.history.length > HISTORY) this.history.shift();
      this.hw.gpus = mergeGpus(this.nvidia, this.win?.vram, engineUse(this.winEng?.eng).byLuid, (this.spec?.gpus ?? []).map((g) => g.name));
      this.power.sample(Date.now(), this.cpuWatts, this.hw.gpus);
      const g = this.hw.gpus[0];
      const vram = g?.memTotal ? Math.round((g.memUsed / g.memTotal) * 100) : undefined;
      if (g) {
        this.gpuHistory.push([g.util, vram ?? 0]);
        if (this.gpuHistory.length > HISTORY) this.gpuHistory.shift();
      }
      const disk = this.hw.disk?.length ? Math.max(...this.hw.disk.map((d) => d.busy)) : undefined;
      if (disk !== undefined || this.hw.net) {
        this.ioHistory.push([disk ?? 0, this.hw.net?.rxBps ?? 0, this.hw.net?.txBps ?? 0]);
        if (this.ioHistory.length > HISTORY) this.ioHistory.shift();
      }
      this.marks.sample(++this.seq, this.cpu, mem, this.count(), { gpu: g?.util, vram, disk });
      if (this.seq % 12 === 1) this.readSpace();
      this.doctor?.sample({ at: Date.now(), cpu: this.cpu, mem, commitPct: this.hw.memory?.commitPct, pagesPerSec: this.hw.memory?.pagesPerSec, gpus: this.hw.gpus, disk: this.hw.disk, space: this.space, procs: this.procsNow() }, () => this.state());
    }
    this.emit();
  }

  private emit() {
    const state = this.state();
    this.told = state.workers;
    this.onState(state);
  }

  private restore() {
    try {
      const s = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<Saved>;
      const limit = parseWorkerLimit(s.limit);
      if (limit !== undefined) this.saved = { limit, by: typeof s.by === 'string' ? s.by : 'someone', at: typeof s.at === 'number' ? s.at : 0 };
    } catch {
      // never set
    }
  }

  private persist() {
    try {
      writeFileSync(this.path, JSON.stringify(this.saved ?? {}, null, 2), { mode: 0o600 });
    } catch {
      // disk issues shouldn't take the office down
    }
  }
}
