import { execFile } from 'node:child_process';
import type { DoctorAction, DoctorFinding, DoctorKind, DoctorState, MachineState } from '../shared/protocol.js';
import { fmtBytes, fmtGb } from '../shared/machine.js';
import { DoctorRules, type DoctorSample } from './machine-doctor-rules.js';
import { officeProcs, procKey, treeOf, Watch, type OfficeProcs, type Owned, type Verdict } from './machine-doctor-procs.js';
import type { ProcRow } from './machine-telemetry.js';

// The machine doctor ("Doktor stroje"): watches the readings the samplers already take, says what's
// wrong and what to do, stops the office's own runaway and orphaned processes by itself (never
// anything else), and hands a problem it can't fix to a worker on the queue.

/** A runaway keeps this much of one core busy at every process reading … */
const RUNAWAY_CORE = 90;
/** … for this long (AGENT_OFFICE_DOCTOR_RUNAWAY_MIN): long enough that a build or a test run isn't one. */
const RUNAWAY_MS = (Number(process.env.AGENT_OFFICE_DOCTOR_RUNAWAY_MIN) || 10) * 60_000;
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
  /** A pin on the monitor. */
  pin(label: string): void;
  changed(): void;
  /** Stops processes, each only if its pid still has that name and start. Resolves to what became of each. */
  stop?(rows: ProcRow[]): Promise<('stopped' | 'gone' | 'mismatch' | 'failed')[]>;
  now?(): number;
  env?: NodeJS.ProcessEnv;
}

/** Stops each process only if its pid still has the name and start it had (Win32_Process), so a reused pid is never hit. */
export function stopVerified(rows: ProcRow[]): Promise<('stopped' | 'gone' | 'mismatch' | 'failed')[]> {
  if (process.platform !== 'win32' || !rows.length) return Promise.resolve(rows.map(() => 'failed' as const));
  const list = rows.map((r) => `@(${r.pid},${r.created},'${r.name.replace(/[^\w.\- ]/g, '')}')`).join(',');
  const script = `foreach ($t in @(${list})) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($t[0])"
  if (-not $p) { 'gone'; continue }
  if ([Math]::Abs($p.CreationDate.ToFileTimeUtc() - $t[1]) -gt 10000000 -or -not ([IO.Path]::GetFileNameWithoutExtension($p.Name) -like "$($t[2])*")) { 'mismatch'; continue }
  try { Stop-Process -Id $t[0] -Force -ErrorAction Stop; 'stopped' } catch { 'failed' }
}`;
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 20_000 }, (_err, out) => {
      const said = String(out ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      resolve(rows.map((_, i) => (['stopped', 'gone', 'mismatch'].includes(said[i]) ? (said[i] as 'stopped' | 'gone' | 'mismatch') : 'failed')));
    });
  });
}

const ago = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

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
  private watch = new Watch({ core: RUNAWAY_CORE, runawayMs: RUNAWAY_MS, orphanMs: ORPHAN_MS });
  private owned = new Map<string, Owned>();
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
    this.escalate = env.AGENT_OFFICE_DOCTOR_ESCALATE !== 'off';
    this.now = deps.now ?? Date.now;
  }

  state(): DoctorState {
    const task = this.deps.openTask();
    return { auto: this.auto, escalate: this.escalate, findings: [...this.findings, ...this.procFindings].map((f) => ({ ...f })), actions: this.actions.slice(), ...(task ? { task } : {}) };
  }

  /** A reading of the hardware: what's wrong now, and a worker for what has lasted. */
  sample(s: DoctorSample, machine: () => MachineState) {
    this.last = s;
    this.findings = this.rules.step(s);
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
    if (!this.escalate) return 'The doctor doesn’t hand work to workers here (AGENT_OFFICE_DOCTOR_ESCALATE=off)';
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

  /** A process reading (Windows): the office's runaways and orphans, stopped when auto-actions are on. */
  procs(rows: ProcRow[]) {
    const who = this.deps.who();
    this.owned = officeProcs(rows, who, this.remembered);
    for (const k of this.tried) if (!this.owned.has(k)) this.tried.delete(k);
    const verdicts = this.watch.step(rows, this.owned, new Set(who.workers.map((w) => w.id)), this.now());
    const was = JSON.stringify(this.procFindings);
    this.procFindings = verdicts.map((v) => this.finding(v));
    this.reportOnly = this.procFindings.filter((_, i) => !verdicts[i].stoppable || !this.auto);
    if (JSON.stringify(this.procFindings) !== was) this.deps.changed();
    if (this.auto) for (const v of verdicts) if (v.stoppable && !this.tried.has(procKey(v.row))) void this.stop(v);
  }

  /** The office's processes a worker may stop, busiest first (pid, name, core, memory), for its task. */
  stoppable(): ProcRow[] {
    return [...this.owned.values()].filter((o) => !o.guarded && (o.row.core >= 10 || o.row.mem >= 500 * 2 ** 20)).map((o) => o.row).sort((a, b) => b.core - a.core || b.mem - a.mem).slice(0, 10);
  }

  private finding(v: Verdict): DoctorFinding {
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
      const said = await (this.deps.stop ?? stopVerified)(rows);
      for (const r of rows) this.tried.add(procKey(r));
      const stopped = rows.filter((_, i) => said[i] === 'stopped');
      const why = v.kind === 'runaway' ? `kept ${v.row.core}% of a core busy for ${ago(this.now() - v.since)}` : 'was left running after its worker went home';
      if (stopped.length) {
        const more = stopped.length > 1 ? ` and ${stopped.length - 1} process${stopped.length > 2 ? 'es' : ''} it started` : '';
        const text = `Stopped ${v.row.name} (pid ${v.row.pid}, ${fmtBytes(v.row.mem)})${more}: it ${why}`;
        this.log('stopped', text);
        this.deps.pin(`🩺 stopped ${v.row.name}`);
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

  /** The worker's task: the machine in numbers and program names (no command lines or paths), and what it may do. */
  private prompt(m: MachineState): string {
    const s = this.last;
    const mem = m.memTotal ? Math.round((m.memUsed / m.memTotal) * 100) : 0;
    const top = (by: 'cpu' | 'mem') =>
      [...(s?.procs ?? [])].sort((a, b) => b[by] - a[by]).slice(0, 8).map((p) => `${p.name} ${by === 'cpu' ? `${Math.round(p.cpu)}%` : fmtBytes(p.mem)}`).join(', ') || 'unknown';
    const lines = [
      'You are the machine doctor of this agent office. The computer the office runs on is slow, stutters or is overloaded. Find out why and say what to do.',
      '',
      `## The machine now (${new Date(this.now()).toISOString()})`,
      `- ${m.spec ? `${m.spec.cpu}, ${m.spec.threads} threads, ${fmtGb(m.spec.mem)} RAM, ${m.spec.os}` : `${m.cores} threads`}`,
      `- CPU ${m.cpu}% · memory ${mem}% (${fmtGb(m.memUsed)} of ${fmtGb(m.memTotal)})${m.memory ? ` · commit ${m.memory.commitPct}% · ${m.memory.pagesPerSec} hard page faults/s` : ''}`,
      ...(m.gpus ?? []).map((g) => `- GPU ${g.name}: ${g.util}% busy${g.memTotal ? `, video memory ${fmtGb(g.memUsed)} of ${fmtGb(g.memTotal)}` : ''}${g.temp !== undefined ? `, ${g.temp} °C` : ''}${g.power !== undefined ? `, ${g.power} W` : ''}`),
      ...(m.disk ?? []).map((d) => `- Disk ${d.name}: ${d.busy}% busy, ${d.queue} waiting, read ${fmtBytes(d.readBps)}/s, write ${fmtBytes(d.writeBps)}/s`),
      ...(s?.space ?? []).map((d) => `- Drive ${d.id}: ${fmtGb(d.free)} free of ${fmtGb(d.size)}`),
      ...(m.net ? [`- Network: ${fmtBytes(m.net.rxBps)}/s in, ${fmtBytes(m.net.txBps)}/s out`] : []),
      `- Workers in the office: ${m.workers}`,
      `- Busiest programs by CPU (% of the machine): ${top('cpu')}`,
      `- Biggest programs by memory: ${top('mem')}`,
      ...(m.gpuProcs?.length ? [`- Programs on the GPU: ${m.gpuProcs.map((p) => `${p.name} ${p.util}% ${fmtBytes(p.mem)}`).join(', ')}`] : []),
      '',
      '## What the doctor found',
      ...([...this.findings, ...this.procFindings].map((f) => `- ${f.kind} (${f.severity}, for ${ago(this.now() - f.since)}): ${f.evidence}`).join('\n') || '- Nothing past its threshold right now: someone asked for a check-up.').split('\n'),
      '',
      '## The office’s own processes you may stop',
      ...(this.stoppable().map((r) => `- pid ${r.pid} · ${r.name} · ${r.core}% of a core · ${fmtBytes(r.mem)}`).join('\n') || '- None right now.').split('\n'),
      '',
      '## Rules',
      '- Diagnose with read-only commands (Task Manager equivalents: Get-Process, Get-CimInstance, nvidia-smi, top, ps). Print no command lines of other programs: they can hold passwords.',
      '- You may stop ONLY the office’s processes listed above, by pid, after checking that pid still has that name. Never stop, uninstall or change anything else: for every other program, say what the person should do.',
      '- Change no system settings and open no pull request unless the cause is in this repository.',
      '- End with a short report: what is wrong, the evidence, what you stopped (if anything), and what the person should do, most important first.',
    ];
    return lines.join('\n');
  }
}
