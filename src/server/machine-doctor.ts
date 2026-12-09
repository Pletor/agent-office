import type { DoctorAction, DoctorFinding, DoctorKind, DoctorState, MachineProc, MachineState } from '../shared/protocol.js';
import { fmtBytes, fmtGb } from '../shared/machine.js';
import { actVerified, type ActResult } from './machine-doctor-act.js';
import { ago, doctorPrompt } from './machine-doctor-prompt.js';
import { DoctorRules, type DoctorSample } from './machine-doctor-rules.js';
import { officeProcs, procKey, treeOf, Watch, type OfficeProcs, type Owned, type Verdict } from './machine-doctor-procs.js';
import { storyLine, tell, type StoryCtx } from './machine-story.js';
import type { ProcRow } from './machine-telemetry.js';

// The machine doctor ("Doktor stroje"): watches the readings the samplers already take, says what's
// wrong, where it comes from and what to change, keeps the CPU free by lowering the office's own busy
// processes' priority first and stopping its runaway and orphaned ones last (never anything else),
// and hands a problem it can't fix to a worker on the queue.

/** A runaway keeps this much of one core busy on average, never under RUNAWAY_FLOOR at a reading, … */
const RUNAWAY_CORE = 80;
const RUNAWAY_FLOOR = 50;
/** … for this long (AGENT_OFFICE_DOCTOR_RUNAWAY_MIN): long enough that a build or a test run isn't one. */
const RUNAWAY_MS = (Number(process.env.AGENT_OFFICE_DOCTOR_RUNAWAY_MIN) || 10) * 60_000;
/** One of the office's processes that busy this long goes to Below normal priority: it keeps working, the machine stays responsive. */
const LOWER_MS = 2 * 60_000;
/** While the whole CPU is overloaded, the office's processes busier than this (% of a core) go down at once. */
const LOWER_NOW_CORE = 25;
/** A worker's process still running this long after the worker went home is an orphan. */
const ORPHAN_MS = 30_000;
/** A finding that has lasted this long goes to a worker … */
const ESCALATE_AFTER_MS = 5 * 60_000;
/** … at most once per kind in this long, and once per time it happens. */
const ESCALATE_GAP_MS = 30 * 60_000;
export const DOCTOR_BY = '🩺 Machine doctor';
const TITLE = '🩺 Machine doctor: why is the machine slow?';
const MOST_ACTIONS = 30;

/** What the doctor needs from the office. */
export interface DoctorDeps {
  /** The office's process and its workers' terminals. */
  who(): OfficeProcs;
  /** Queue the doctor's task (on the floor it picks); returns why it can't. */
  queue(prompt: string, title: string, owner?: string): string | undefined;
  /** The doctor's task while it's on the queue, not done: its status and why it waits, if it does. */
  openTask(): string | undefined;
  toast(text: string, level: 'info' | 'warn' | 'error'): void;
  /** A pin on the monitor, with what to change. */
  pin(label: string, advice?: string, procs?: MachineProc[]): void;
  changed(): void;
  /** A worker's name, floor and task, for where a process comes from. */
  worker?(id: string): { worker?: string; floor?: string; task?: string } | undefined;
  /** The web servers workers started: port by pid. */
  ports?(): Map<number, number>;
  /** Stops processes or lowers their priority, each only if its pid still has that name and start. */
  act?(rows: ProcRow[], action: 'stop' | 'lower'): Promise<ActResult[]>;
  now?(): number;
  env?: NodeJS.ProcessEnv;
}

/** What a process reading needs besides the processes, to tell their stories. */
export type ReadingCtx = Pick<StoryCtx, 'cores' | 'threads' | 'workers' | 'cmds' | 'gpu'>;

export class Doctor {
  readonly auto: boolean;
  readonly escalate: boolean;
  private rules = new DoctorRules();
  private findings: DoctorFinding[] = [];
  private procFindings: DoctorFinding[] = [];
  /** The process findings the doctor doesn't fix itself, which may go to a worker like the hardware ones. */
  private reportOnly: DoctorFinding[] = [];
  private actions: DoctorAction[] = [];
  private remembered = new Map<string, string>();
  private watch = new Watch({ core: RUNAWAY_CORE, floor: RUNAWAY_FLOOR, runawayMs: RUNAWAY_MS, orphanMs: ORPHAN_MS, lowered: LOWER_NOW_CORE });
  private heavy = new Watch({ core: RUNAWAY_CORE, floor: RUNAWAY_FLOOR, runawayMs: LOWER_MS, orphanMs: Infinity });
  /** The most of a core each process kept busy at a reading, by procKey. */
  peaks = new Map<string, number>();
  /** Each process's story at the last reading, by procKey. */
  private stories = new Map<string, MachineProc>();
  /** Processes already turned down, by procKey. */
  private lowered = new Set<string>();
  owned = new Map<string, Owned>();
  /** Processes being stopped now, by procKey: not tried twice at once. */
  private stopping = new Set<string>();
  /** Processes it has tried to stop (stopped or failed): never tried again, by procKey. */
  private tried = new Set<string>();
  /** Findings already handed to a worker, by kind|key, while they last; and when each kind last went. */
  private escalated = new Set<string>();
  private lastByKind = new Map<DoctorKind, number>();
  private now: () => number;
  private last?: DoctorSample;

  constructor(private deps: DoctorDeps) {
    const env = deps.env ?? process.env;
    this.auto = env.AGENT_OFFICE_DOCTOR !== 'off';
    // Only on a click by default: a worker can only advise, and a lasting problem outside the office queued a new one every few minutes.
    this.escalate = env.AGENT_OFFICE_DOCTOR_ESCALATE === 'on';
    this.now = deps.now ?? Date.now;
  }

  state(): DoctorState {
    const task = this.deps.openTask();
    return { auto: this.auto, escalate: this.escalate, findings: [...this.findings, ...this.procFindings].map((f) => ({ ...f })), actions: this.actions.slice(), ...(task ? { task } : {}) };
  }

  /** A reading of the hardware: what's wrong now, and a worker for what has lasted. */
  sample(s: DoctorSample, machine: () => MachineState) {
    this.last = s;
    this.findings = this.rules.step(s).map((f) => this.withProcs(f, s));
    // The whole CPU is overloaded: the office's own busy processes make way at once.
    if (this.auto && this.findings.some((f) => f.kind === 'cpu')) {
      const busy = [...this.owned.values()].filter((o) => !o.guarded && o.row.core >= LOWER_NOW_CORE).map((o) => o.row);
      void this.lower(busy, 'the CPU is overloaded');
    }
    const live = new Set([...this.findings, ...this.procFindings].map((f) => `${f.kind}|${f.key}`));
    for (const id of this.escalated) if (!live.has(id)) this.escalated.delete(id);
    const due = [...this.findings, ...this.reportOnly].find((f) => this.now() - f.since >= ESCALATE_AFTER_MS && !this.escalated.has(`${f.kind}|${f.key}`) && this.now() - (this.lastByKind.get(f.kind) ?? -Infinity) >= ESCALATE_GAP_MS);
    if (!due || !this.escalate) return;
    // Tried once per time it happens, whether or not it got on the queue: a refusal isn't retried every 5 s.
    this.escalated.add(`${due.kind}|${due.key}`);
    this.lastByKind.set(due.kind, this.now());
    const err = this.handOver(machine());
    if (err) this.log('failed', `Didn’t hand "${due.evidence}" to a worker: ${err}`);
  }

  /** Someone pressed "Ask the doctor": the same task, now. Returns why it can't. */
  ask(by: string, owner: string | undefined, machine: MachineState): string | undefined {
    return this.handOver(machine, by, owner);
  }

  /** Why the doctor can't queue its task now, if it can't. */
  private refused(m: MachineState): string | undefined {
    const open = this.deps.openTask();
    if (open) return `the doctor’s task is already on the queue (${open})`;
    const mem = m.memTotal ? Math.round((m.memUsed / m.memTotal) * 100) : 0;
    const free = m.memTotal - m.memUsed;
    if (mem >= 90 || (m.memory?.commitPct ?? 0) >= 90 || free < 1.5 * 2 ** 30) return `memory is too full for another worker (${mem}% used, ${fmtGb(free)} free; a worker needs 300-500 MB): close programs first, see the advice`;
    return undefined;
  }

  private handOver(m: MachineState, by = DOCTOR_BY, owner?: string): string | undefined {
    const why = this.refused(m) ?? this.deps.queue(this.prompt(m), TITLE, owner);
    if (why) return why;
    this.log('escalated', `${by === DOCTOR_BY ? 'Handed the machine to a worker' : `${by} asked a worker to look at the machine`}: ${TITLE.replace(/^🩺 /, '')}`);
    this.deps.toast(`🩺 The machine doctor queued a worker to look at the machine`, 'info');
    return undefined;
  }

  /**
   * A process reading (Windows): every process's story (returned, for the monitor), the office's busy
   * ones turned down, its runaways and orphans stopped when auto-actions are on, anyone else's reported.
   */
  procs(rows: ProcRow[], ctx: ReadingCtx): MachineProc[] {
    const who = this.deps.who();
    this.owned = officeProcs(rows, who, this.remembered);
    const alive = new Set(rows.map(procKey));
    for (const set of [this.tried, this.lowered]) for (const k of set) if (!alive.has(k)) set.delete(k);
    for (const k of this.peaks.keys()) if (!alive.has(k)) this.peaks.delete(k);
    for (const r of rows) if (r.core > (this.peaks.get(procKey(r)) ?? 0)) this.peaks.set(procKey(r), r.core);
    const told = tell(rows, { ...ctx, now: this.now(), owned: this.owned, peaks: this.peaks, ports: this.deps.ports?.(), worker: this.deps.worker });
    this.stories = new Map(told.map((p, i) => [procKey(rows[i]), p]));
    const live = new Set(who.workers.map((w) => w.id));
    if (this.auto) {
      const heavy = this.heavy.step(rows, this.owned, live, this.now()).filter((v) => v.kind === 'runaway' && v.stoppable);
      void this.lower(heavy.map((v) => v.row), `busy for ${ago(LOWER_MS)}`);
    }
    const verdicts = this.watch.step(rows, this.owned, live, this.now(), this.lowered);
    const was = JSON.stringify(this.procFindings);
    this.procFindings = verdicts.map((v) => this.finding(v));
    this.reportOnly = this.procFindings.filter((_, i) => !verdicts[i].stoppable || !this.auto);
    if (JSON.stringify(this.procFindings) !== was) this.deps.changed();
    if (this.auto) for (const v of verdicts) if (v.stoppable && !this.tried.has(procKey(v.row))) void this.stop(v);
    return told;
  }

  /** The programs behind a hardware finding, busiest first, with their stories; their advice after the rule's. */
  private withProcs(f: DoctorFinding, s: DoctorSample): DoctorFinding {
    const by = f.kind === 'memory' || f.kind === 'paging' ? 'mem' : f.kind === 'disk-busy' ? 'io' : f.kind === 'cpu' ? 'cpu' : undefined;
    if (!by || !s.procs?.length) return f;
    const procs = [...s.procs].sort((a, b) => (b[by] ?? 0) - (a[by] ?? 0)).slice(0, 3);
    const more = [...new Set(procs.flatMap((p) => (p.advice ? [p.advice] : [])))];
    return { ...f, procs, advice: [f.advice, ...more].join(' ') };
  }

  /** Lowers the office's processes to Below normal priority, once each, and says so. */
  private async lower(rows: ProcRow[], why: string) {
    const todo = rows.filter((r) => !this.lowered.has(procKey(r)));
    if (!todo.length) return;
    for (const r of todo) this.lowered.add(procKey(r));
    const said = await (this.deps.act ?? actVerified)(todo, 'lower');
    const done = todo.filter((_, i) => said[i] === 'done');
    const failed = todo.filter((_, i) => said[i] === 'failed');
    if (failed.length) this.log('failed', `Couldn’t lower ${failed.map((r) => `${r.name} (pid ${r.pid})`).join(', ')}: ${why}`);
    if (!done.length) return;
    const first = this.stories.get(procKey(done[0]));
    const text = `Lowered ${done.map((r) => `${r.name} (pid ${r.pid})`).join(', ')} to Below normal priority: ${why}${first ? ` · ${storyLine(first)}` : ''}`;
    this.log('lowered', text);
    this.deps.pin(`🩺 lowered ${done[0].name}${done.length > 1 ? ` +${done.length - 1}` : ''}`, first?.advice, done.flatMap((r) => this.stories.get(procKey(r)) ?? []));
    this.deps.toast(`🩺 ${text}`, 'info');
  }

  /** The office's processes a worker may stop, busiest first, with their stories, for its task. */
  stoppable(): MachineProc[] {
    return [...this.owned.values()]
      .filter((o) => !o.guarded && (o.row.core >= 10 || o.row.mem >= 500 * 2 ** 20))
      .sort((a, b) => b.row.core - a.row.core || b.row.mem - a.row.mem)
      .slice(0, 10)
      .map((o) => this.stories.get(procKey(o.row)) ?? { name: o.row.name, pid: o.row.pid, cpu: 0, mem: o.row.mem });
  }

  private finding(v: Verdict): DoctorFinding {
    const f = this.bare(v);
    const story = this.stories.get(procKey(v.row));
    return story ? { ...f, evidence: `${storyLine(story)} · ${f.evidence}`, advice: story.advice ? `${f.advice} ${story.advice}` : f.advice, procs: [story] } : f;
  }

  private bare(v: Verdict): DoctorFinding {
    const r = v.row;
    if (v.kind === 'runaway' && !v.stoppable) {
      const office = this.owned.get(procKey(r));
      return { kind: 'runaway', key: String(r.pid), severity: 'warn', since: v.since, evidence: `${r.name} (pid ${r.pid}${office ? `, ${office.guarded}` : ', not the office’s'}) has kept ${r.core}% of a core busy for ${ago(this.now() - v.since)}`, advice: office ? 'The doctor never stops this one: if it stays stuck, restart the worker or the office.' : 'The doctor only stops the office’s own processes: if you don’t need this program, close it (Task Manager → End task).' };
    }
    return v.kind === 'runaway'
      ? { kind: 'runaway', key: String(r.pid), severity: 'warn', since: v.since, evidence: `${r.name} (pid ${r.pid}, the office’s) has kept ${r.core}% of a core busy for ${ago(this.now() - v.since)}`, advice: this.auto ? 'The doctor stops it and what it started.' : 'Stop it from its worker’s terminal, or turn AGENT_OFFICE_DOCTOR back on.' }
      : { kind: 'orphan', key: String(r.pid), severity: 'warn', since: v.since, evidence: `${r.name} (pid ${r.pid}) is still running after its worker went home`, advice: this.auto ? 'The doctor stops it.' : 'Nothing uses it any more: stop it.' };
  }

  private async stop(v: Verdict) {
    const root = [...this.owned.values()].find((o) => o.row === v.row);
    if (!root) return;
    const rows = treeOf(root, this.owned).filter((r) => !this.stopping.has(procKey(r)) && !this.tried.has(procKey(r)));
    if (!rows.length) return;
    for (const r of rows) this.stopping.add(procKey(r));
    try {
      const said = await (this.deps.act ?? actVerified)(rows, 'stop');
      for (const r of rows) this.tried.add(procKey(r));
      const stopped = rows.filter((_, i) => said[i] === 'done');
      const why = v.kind === 'runaway' ? `kept ${v.row.core}% of a core busy for ${ago(this.now() - v.since)}` : 'was left running after its worker went home';
      if (stopped.length) {
        const more = stopped.length > 1 ? ` and ${stopped.length - 1} process${stopped.length > 2 ? 'es' : ''} it started` : '';
        const story = this.stories.get(procKey(v.row));
        const text = `Stopped ${v.row.name} (pid ${v.row.pid}, ${fmtBytes(v.row.mem)})${more}: it ${why}${story ? ` · ${storyLine(story)}` : ''}`;
        this.log('stopped', text);
        this.deps.pin(`🩺 stopped ${v.row.name}`, story?.advice, story ? [story] : undefined);
        this.deps.toast(`🩺 ${text}`, 'warn');
      } else if (said.some((s) => s === 'failed')) {
        this.log('failed', `Couldn’t stop ${v.row.name} (pid ${v.row.pid}): it ${why}`);
      }
      // 'gone' or 'mismatch': it ended by itself, or the pid is someone else's now; nothing to say.
    } finally {
      for (const r of rows) this.stopping.delete(procKey(r));
    }
  }

  private log(kind: DoctorAction['kind'], text: string) {
    this.actions = [...this.actions, { at: this.now(), kind, text }].slice(-MOST_ACTIONS);
    this.deps.changed();
  }

  /** The worker's task (machine-doctor-prompt.ts). */
  private prompt(m: MachineState): string {
    return doctorPrompt(m, { now: this.now(), last: this.last, findings: [...this.findings, ...this.procFindings], stoppable: this.stoppable(), actions: this.actions.slice(-8).map((a) => a.text) });
  }
}
