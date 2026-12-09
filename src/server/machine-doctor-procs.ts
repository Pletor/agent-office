import type { ProcRow } from './machine-telemetry.js';

// Which processes are provably the office's own, and which of those the doctor may stop. A process is
// the office's when its chain of parents reaches the office's own process, each parent started before
// its child (Windows keeps a dead parent's pid in the child, and pids are reused), or when it was seen
// in that chain before (a worker's leftover whose parent has gone, so the chain is broken now).
// Pure: a process reading and who's who in, verdicts out.

/** A process is the same process while it has the same pid and start. */
export const procKey = (p: Pick<ProcRow, 'pid' | 'created'>) => `${p.pid}@${p.created}`;

export interface OfficeProcs {
  officePid: number;
  /** Each live worker's terminal process; `agent` when the worker is an agent (whose CLI may sit one process below it). */
  workers: { id: string; pid?: number; agent: boolean }[];
}

export interface Owned {
  row: ProcRow;
  /** The worker whose terminal it runs under, '' for the office's own (a git, an install, a sampler). */
  worker: string;
  /** Why the doctor must never stop it, if so. */
  guarded?: string;
}

/**
 * The office's processes in `procs`, by procKey. `remembered` is what was the office's at earlier
 * readings (procKey → worker), and is brought up to date.
 */
export function officeProcs(procs: ProcRow[], who: OfficeProcs, remembered: Map<string, string>): Map<string, Owned> {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const ptys = new Map(who.workers.filter((w) => w.pid).map((w) => [w.pid!, w]));
  const memo = new Map<number, string | null>();
  /** The worker a process runs under ('' for the office itself), or null when it isn't the office's. */
  const ownerOf = (p: ProcRow, depth = 0): string | null => {
    const had = memo.get(p.pid);
    if (had !== undefined) return had;
    let r: string | null;
    if (p.pid === who.officePid) r = '';
    else {
      const parent = byPid.get(p.ppid);
      const up = parent && parent.pid !== p.pid && parent.created <= p.created && depth < 64 ? ownerOf(parent, depth + 1) : null;
      if (up === null) r = remembered.get(procKey(p)) ?? null;
      else r = ptys.has(p.pid) ? ptys.get(p.pid)!.id : up;
    }
    memo.set(p.pid, r);
    return r;
  };
  const out = new Map<string, Owned>();
  for (const p of procs) {
    const worker = ownerOf(p);
    if (worker === null) continue;
    const parent = byPid.get(p.ppid);
    const guarded =
      p.pid === who.officePid
        ? 'the office itself'
        : p.ppid === who.officePid
          ? 'started by the office directly (a terminal, an agent, a sampler)'
          : ptys.has(p.pid)
            ? 'a worker’s terminal'
            : parent && ptys.get(parent.pid)?.agent
              ? 'a worker’s agent'
              : undefined;
    out.set(procKey(p), { row: p, worker, ...(guarded ? { guarded } : {}) });
  }
  remembered.clear();
  for (const [k, o] of out) if (o.worker) remembered.set(k, o.worker);
  return out;
}

/** The process and every process of the office's under it, children before parents, without guarded ones. */
export function treeOf(root: Owned, owned: Map<string, Owned>): ProcRow[] {
  const kids = new Map<number, Owned[]>();
  for (const o of owned.values()) kids.set(o.row.ppid, [...(kids.get(o.row.ppid) ?? []), o]);
  const out: ProcRow[] = [];
  const walk = (o: Owned, depth: number) => {
    if (depth > 64) return;
    for (const k of kids.get(o.row.pid) ?? []) if (k.row.created >= o.row.created) walk(k, depth + 1);
    if (!o.guarded) out.push(o.row);
  };
  walk(root, 0);
  return out;
}

export interface Verdict {
  kind: 'runaway' | 'orphan';
  row: ProcRow;
  /** When it started being one. */
  since: number;
  /** Whether the doctor may stop it: the office's, and not guarded. Anything else it only reports. */
  stoppable: boolean;
}

/**
 * Tracks every process reading by reading: a runaway keeps at least `floor`% of a core busy at every
 * reading for `runawayMs`, and `core`% on average (a busy loop on a loaded machine dips now and then),
 * stoppable only when it's the office's and not guarded; an orphan is one of the office's still
 * running `orphanMs` after its worker went home.
 */
export class Watch {
  private hot = new Map<string, { since: number; sum: number; n: number }>();
  private orphaned = new Map<string, number>();

  constructor(private opts: { core: number; floor?: number; runawayMs: number; orphanMs: number; /** The bar (average and floor, % of a core) for a process the doctor turned down, which then gets less CPU. */ lowered?: number }) {}

  step(all: ProcRow[], owned: Map<string, Owned>, live: Set<string>, now: number, lowered: Set<string> = new Set()): Verdict[] {
    const out: Verdict[] = [];
    const hot = new Map<string, { since: number; sum: number; n: number }>();
    const orphaned = new Map<string, number>();
    for (const row of all) {
      const k = procKey(row);
      const o = owned.get(k);
      const stoppable = !!o && !o.guarded;
      // Turned down, it gets only what's left: its lower share mustn't reset the clock it was judged on.
      const low = lowered.has(k) && this.opts.lowered !== undefined;
      const core = low ? this.opts.lowered! : this.opts.core;
      if (row.core >= (low ? core : (this.opts.floor ?? core))) {
        const was = this.hot.get(k);
        const h = { since: was?.since ?? now, sum: (was?.sum ?? 0) + row.core, n: (was?.n ?? 0) + 1 };
        hot.set(k, h);
        if (now - h.since >= this.opts.runawayMs && h.sum / h.n >= core) out.push({ kind: 'runaway', row, since: h.since, stoppable });
      }
      if (stoppable && o.worker && !live.has(o.worker)) {
        const since = this.orphaned.get(k) ?? now;
        orphaned.set(k, since);
        if (now - since >= this.opts.orphanMs && !out.some((v) => v.row === row)) out.push({ kind: 'orphan', row, since, stoppable });
      }
    }
    this.hot = hot;
    this.orphaned = orphaned;
    return out;
  }
}
