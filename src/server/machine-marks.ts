import type { MachineMark, MachineProc } from '../shared/protocol.js';
import { topProcs } from './machine-probe.js';

// The pins on the wall monitor's graphs: when the CPU or memory got busier or the worker count moved,
// with what was running on the machine then.

/** Where the monitor turns amber, then red (loadColor on the client). */
const LEVELS = [70, 90];
/** A level only lets go this far under its line, so a reading bouncing on the line doesn't pin it again and again. */
const SETTLE = 10;
/** A rise or fall this big in one reading is worth a pin of its own. */
const JUMP = 25;
/** The most pins kept. */
const MOST = 12;
/** Looking up what's running costs CPU itself, so at most once this often; pins in between share the last look. */
const PROBE_GAP_MS = 30_000;

/** Where a gauge was: its color level (0 green, 1 amber, 2 red) and its last reading. */
export interface Gauge {
  level: number;
  last: number;
}

const levelOf = (v: number) => LEVELS.filter((t) => v >= t).length;

/** A new reading on a gauge: where it's at now, and what's worth a pin (rising a level, or a jump), if anything. */
export function step(prev: Gauge | undefined, v: number, name: string, jumps = true): { gauge: Gauge; label?: string } {
  if (!prev) return { gauge: { level: levelOf(v), last: v } };
  let level = prev.level;
  while (level > 0 && v < LEVELS[level - 1] - SETTLE) level--;
  const rose = levelOf(v) > level;
  if (rose) level = levelOf(v);
  const gauge = { level, last: v };
  if (rose) return { gauge, label: `${name} ${v}%` };
  if (jumps && Math.abs(v - prev.last) >= JUMP) return { gauge, label: `${name} ${prev.last}% → ${v}%` };
  return { gauge };
}

export interface MarksOpts {
  /** Every program running now (probeProcs). */
  probe: () => Promise<MachineProc[]>;
  /** A pin got its log after the reading it's on was sent: everyone needs the new state. */
  changed: () => void;
  /** How many readings the monitor graphs: older pins are off its left edge. */
  window: number;
  gap?: number;
  now?: () => number;
  /** A pin has what was running then: it's ready to keep (MarkHistory). */
  done?: (mark: MachineMark) => void;
}

/** What else a reading has: the first GPU's load and video memory, and the busiest disk, percents. */
export interface MoreGauges {
  gpu?: number;
  vram?: number;
  disk?: number;
}

export class MachineMarks {
  marks: MachineMark[] = [];
  private n = 0;
  private cpu?: Gauge;
  private mem?: Gauge;
  private more: Record<keyof MoreGauges, Gauge | undefined> = { gpu: undefined, vram: undefined, disk: undefined };
  private workers?: number;
  private probing = false;
  private probed?: { at: number; procs: MachineProc[] };
  private gap: number;
  private now: () => number;

  constructor(private opts: MarksOpts) {
    this.gap = opts.gap ?? PROBE_GAP_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Reading `seq`: pins what's happened since the last one, and looks up what's running for any pin without it. Never waits. */
  sample(seq: number, cpu: number, mem: number, workers: number, more: MoreGauges = {}) {
    const pin = (kind: MachineMark['kind'], label: string) => this.marks.push({ n: ++this.n, seq, at: this.now(), kind, label });
    const c = step(this.cpu, cpu, 'CPU');
    this.cpu = c.gauge;
    if (c.label) pin('cpu', c.label);
    const m = step(this.mem, mem, 'Memory');
    this.mem = m.gauge;
    if (m.label) pin('mem', m.label);
    for (const [key, name, kind] of [['gpu', 'GPU', 'gpu'], ['vram', 'VRAM', 'gpu'], ['disk', 'Disk', 'disk']] as const) {
      const v = more[key];
      if (v === undefined) continue;
      // A GPU and a disk swing by a lot from one reading to the next: only a rise past a level pins them.
      const r = step(this.more[key], v, name, false);
      this.more[key] = r.gauge;
      if (r.label) pin(kind, r.label);
    }
    if (this.workers !== undefined && workers !== this.workers) pin('workers', `👷 ${this.workers} → ${workers}`);
    this.workers = workers;
    this.marks = this.marks.filter((k) => k.seq > seq - this.opts.window).slice(-MOST);
    if (this.marks.some((k) => !k.procs)) this.lookUp();
  }

  /** A pin for something the doctor did, on reading `seq`: with the processes it acted on, or else what was running then. */
  note(seq: number, label: string, advice?: string, procs?: MachineProc[]) {
    const m: MachineMark = { n: ++this.n, seq, at: this.now(), kind: 'doctor', label, ...(advice ? { advice } : {}), ...(procs?.length ? { procs } : {}) };
    this.marks = [...this.marks, m].slice(-MOST);
    if (m.procs) this.opts.done?.(m);
    else this.lookUp();
  }

  private lookUp() {
    if (this.probed && this.now() - this.probed.at < this.gap) return this.fill(this.probed.procs);
    if (this.probing) return;
    this.probing = true;
    // A failed look is an empty log, so it isn't tried again until the gap is up.
    void this.opts
      .probe()
      .catch(() => [])
      .then((procs) => {
        this.probing = false;
        this.probed = { at: this.now(), procs };
        this.fill(procs);
        this.opts.changed();
      });
  }

  private fill(procs: MachineProc[]) {
    for (const k of this.marks) {
      if (k.procs) continue;
      k.procs = topProcs(procs, k.kind === 'mem' ? 'mem' : k.kind === 'gpu' ? 'gpu' : k.kind === 'disk' ? 'io' : 'cpu');
      this.opts.done?.(k);
    }
  }
}
