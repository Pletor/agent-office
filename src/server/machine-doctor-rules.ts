import type { DoctorFinding, DoctorKind, MachineDisk, MachineGpu, MachineProc } from '../shared/protocol.js';
import { fmtBytes, fmtGb } from '../shared/machine.js';

// The machine doctor's rules on the hardware: a condition counts once it has held for a while (not a
// single build step), and lets go only well under its line, so a reading bouncing on it doesn't come
// and go. Pure: what the machine looked like in, what's wrong out.

/** How long a condition holds before it's a finding. */
export const SUSTAIN_MS = 30_000;

/** One reading of the machine, as the doctor sees it. */
export interface DoctorSample {
  at: number;
  /** Percents. */
  cpu: number;
  mem: number;
  commitPct?: number;
  pagesPerSec?: number;
  gpus?: MachineGpu[];
  disk?: MachineDisk[];
  /** Free space per drive, bytes. */
  space?: { id: string; size: number; free: number }[];
  /** The busiest programs now (by name, CPU as a percent of the machine), for the evidence. */
  procs?: MachineProc[];
}

interface Rule {
  kind: DoctorKind;
  /** Each thing it watches now: its key, whether it's over the line, still over the lower line, and what to say. */
  check(s: DoctorSample): { key: string; on: boolean; hold: boolean; severity: DoctorFinding['severity']; evidence: string; advice: string }[];
  /** How long it must hold; the disk space rule needs no waiting. */
  sustain?: number;
}

const busiest = (s: DoctorSample, by: 'cpu' | 'mem', n = 3) =>
  [...(s.procs ?? [])]
    .sort((a, b) => b[by] - a[by])
    .slice(0, n)
    .map((p) => `${p.name} ${by === 'mem' ? fmtBytes(p.mem) : `${Math.round(p.cpu)}%`}`)
    .join(', ') || 'unknown';

const RULES: Rule[] = [
  {
    kind: 'cpu',
    check: (s) => [{ key: 'cpu', on: s.cpu >= 90, hold: s.cpu >= 80, severity: s.cpu >= 98 ? 'critical' : 'warn', evidence: `CPU ${s.cpu}% · busiest: ${busiest(s, 'cpu')}`, advice: 'Pause or close the busiest programs, and hire no more workers until it settles; workers already working will be slow.' }],
  },
  {
    kind: 'memory',
    check: (s) => {
      const commit = s.commitPct ?? 0;
      return [{ key: 'memory', on: s.mem >= 90 || commit >= 90, hold: s.mem >= 85 || commit >= 85, severity: s.mem >= 95 || commit >= 95 ? 'critical' : 'warn', evidence: `memory ${s.mem}%${s.commitPct !== undefined ? ` · commit ${commit}%` : ''} · biggest: ${busiest(s, 'mem')}`, advice: 'Close the programs holding the most memory or send idle workers home; every new worker takes another 300-500 MB.' }];
    },
  },
  {
    kind: 'paging',
    check: (s) => [{ key: 'paging', on: (s.pagesPerSec ?? 0) >= 1000, hold: (s.pagesPerSec ?? 0) >= 500, severity: 'warn', evidence: `${s.pagesPerSec ?? 0} hard page faults/s · memory ${s.mem}%`, advice: 'The machine is reading memory back from disk, which makes everything stutter: free memory by closing big programs.' }],
  },
  {
    kind: 'vram',
    check: (s) =>
      (s.gpus ?? []).flatMap((g) => {
        if (!g.memTotal) return [];
        const pct = Math.round((g.memUsed / g.memTotal) * 100);
        return [{ key: g.name, on: pct >= 95, hold: pct >= 90, severity: 'warn' as const, evidence: `${g.name}: video memory ${pct}% (${fmtGb(g.memUsed)} of ${fmtGb(g.memTotal)})`, advice: 'Close a game, a local model or a browser tab with heavy graphics; past this the card swaps to system memory and slows down.' }];
      }),
  },
  {
    kind: 'gpu',
    check: (s) => (s.gpus ?? []).map((g) => ({ key: g.name, on: g.util >= 95, hold: g.util >= 85, severity: 'warn' as const, evidence: `${g.name}: ${g.util}% busy${g.temp !== undefined ? ` · ${g.temp} °C` : ''}`, advice: 'Something is keeping the graphics card fully busy: see the GPU programs below, and close what you don’t need.' })),
  },
  {
    kind: 'disk-busy',
    check: (s) => (s.disk ?? []).map((d) => ({ key: d.name, on: d.busy >= 90 && d.queue >= 2, hold: d.busy >= 70, severity: 'warn' as const, evidence: `disk ${d.name}: ${d.busy}% busy, ${d.queue} waiting · read ${fmtBytes(d.readBps)}/s, write ${fmtBytes(d.writeBps)}/s`, advice: 'The disk can’t keep up (installs, builds, indexing or antivirus): let it finish, or pause what’s writing most.' })),
  },
  {
    kind: 'disk-space',
    sustain: 0,
    check: (s) =>
      (s.space ?? []).filter((d) => d.size > 0).map((d) => {
        const pct = (d.free / d.size) * 100;
        return { key: d.id, on: pct < 5 || d.free < 10 * 2 ** 30, hold: pct < 6 || d.free < 12 * 2 ** 30, severity: pct < 2 || d.free < 2 * 2 ** 30 ? ('critical' as const) : ('warn' as const), evidence: `${d.id} has ${fmtGb(d.free)} free of ${fmtGb(d.size)} (${pct.toFixed(1)}%)`, advice: `Free space on ${d.id}: old worktrees, node_modules, caches and temp files; builds and git fail when it runs out.` };
      }),
  },
];

/** The doctor's findings on the hardware, reading by reading. */
export class DoctorRules {
  /** When each condition began, by kind and key, while it holds. */
  private since = new Map<string, number>();

  step(s: DoctorSample): DoctorFinding[] {
    const out: DoctorFinding[] = [];
    const seen = new Set<string>();
    for (const rule of RULES) {
      for (const c of rule.check(s)) {
        const id = `${rule.kind}|${c.key}`;
        const began = this.since.get(id);
        if (began === undefined ? !c.on : !c.hold) continue;
        seen.add(id);
        const since = began ?? s.at;
        this.since.set(id, since);
        if (s.at - since >= (rule.sustain ?? SUSTAIN_MS)) out.push({ kind: rule.kind, key: c.key, severity: c.severity, since, evidence: c.evidence, advice: c.advice });
      }
    }
    for (const id of this.since.keys()) if (!seen.has(id)) this.since.delete(id);
    return out;
  }
}
