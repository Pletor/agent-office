// What the office's machine says (see MachineState), for the hire dialogs, the queue and the monitor on the wall.

import type { MachineMark, MachineState, ProcStoryProc } from './protocol.js';

/** The office has as many workers as it takes. */
export function officeFull(s: MachineState): boolean {
  return s.limit !== undefined && s.workers >= s.limit;
}

/** What the hire dialog says while the machine is under pressure. */
export function pressureNote(s: MachineState): string | undefined {
  return s.pressure ? `⚠️ This machine is under pressure: ${s.pressure}. Another worker may slow down the ones already working.` : undefined;
}

/** Green while there's room, amber when it's getting full, red from where hiring gets a warning. */
export function loadColor(pct: number): string {
  return pct >= 90 ? '#ef476f' : pct >= 70 ? '#ffd166' : '#06d6a0';
}

export function fmtGb(bytes: number): string {
  const gb = bytes / 2 ** 30;
  return `${gb.toFixed(gb < 10 ? 1 : 0)} GB`;
}

/** A program's memory: MB under a gigabyte. */
export function fmtBytes(bytes: number): string {
  return bytes < 2 ** 30 ? `${Math.round(bytes / 2 ** 20)} MB` : fmtGb(bytes);
}

/** Where reading `seq` is in the history (MachineState.seq is its last entry), or -1 once it's off the graph. */
export function markIndex(s: MachineState, seq: number): number {
  const i = s.history.length - 1 - ((s.seq ?? 0) - seq);
  return i >= 0 && i < s.history.length ? i : -1;
}

/** A pin's log, as the wall shows it: when, what happened, and the busiest `n` programs then. */
export function markLine(m: MachineMark, n = 5): string {
  const d = new Date(m.at);
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const procs = m.procs ? m.procs.slice(0, n).map((p) => `${p.name} ${m.kind === 'mem' ? fmtBytes(p.mem) : m.kind === 'gpu' && p.gpu !== undefined ? `${p.gpu}% GPU` : m.kind === 'disk' && p.io !== undefined ? fmtRate(p.io) : `${Math.round(p.cpu)}%`}`) : ['…'];
  return [`${time} ${m.label}`, ...procs].join(' · ');
}

/** Bytes a second, short: "820 kB/s", "12 MB/s". */
export function fmtRate(bps: number): string {
  if (bps < 1e3) return `${Math.round(bps)} B/s`;
  if (bps < 1e6) return `${Math.round(bps / 1e3)} kB/s`;
  return `${(bps / 1e6).toFixed(bps < 1e7 ? 1 : 0)} MB/s`;
}

/** The busiest disk, the network and paging on one line for the wall: "💽 C: 45% · 🌐 ↓ 1.2 MB/s ↑ 40 kB/s · 📄 12 faults/s" (and the commit charge once it's high). */
export function hwLine(s: MachineState): string {
  const parts: string[] = [];
  const disk = [...(s.disk ?? [])].sort((a, b) => b.busy - a.busy)[0];
  if (disk) parts.push(`💽 ${disk.name.replace(/^\d+\s+/, '')} ${disk.busy}%${disk.queue >= 2 ? ` (${disk.queue} waiting)` : ''}`);
  if (s.net) parts.push(`🌐 ↓ ${fmtRate(s.net.rxBps)} ↑ ${fmtRate(s.net.txBps)}`);
  if (s.memory) parts.push(`📄 ${s.memory.pagesPerSec} faults/s${s.memory.commitPct >= 80 ? ` · commit ${s.memory.commitPct}%` : ''}`);
  return parts.join(' · ');
}

/** What the doctor says on the wall: how many problems, or that all's well. */
export function doctorLine(s: MachineState): { text: string; color: string } | undefined {
  const d = s.doctor;
  if (!d) return undefined;
  const n = d.findings.length;
  if (!n) return { text: '🩺 All well', color: '#06d6a0' };
  const critical = d.findings.some((f) => f.severity === 'critical');
  return { text: `🩺 ${n} problem${n === 1 ? '' : 's'}`, color: critical ? '#ef476f' : '#ffd166' };
}

/** How long, short: "40 s", "12 min", "3 h". */
export const agoText = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : ms < 2 * 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`);

/** One process's story in a line: "node (pid 123) · npm test · Ann's worker on agent-office, task "Fix login" · under bash ← node · 12 min · peak 100%". */
export function storyLine(p: ProcStoryProc): string {
  // Without a pid (not Windows) nothing is known of where it came from.
  const where = p.office ? (p.office.worker ? `${p.office.worker}${p.office.floor ? ` on ${p.office.floor}` : ''}${p.office.task ? `, task "${p.office.task}"` : ''}` : 'the office itself') : p.pid !== undefined ? 'not the office’s' : undefined;
  return [
    `${p.name}${p.pid !== undefined ? ` (pid ${p.pid}${p.count && p.count > 1 ? `, ${p.count} processes` : ''})` : ''}`,
    p.work,
    where,
    p.chain?.length ? `under ${p.chain.join(' ← ')}` : undefined,
    p.age !== undefined ? `running ${agoText(p.age)}` : undefined,
    p.peak !== undefined ? `peak ${p.peak}% of a core` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Money, short: "0.42 Kč", "12.5 Kč", "380 Kč". */
export const fmtCost = (n: number, currency: string) => `${n.toFixed(n < 1 ? 2 : n < 100 ? 1 : 0)} ${currency}`;

/** A time of day, "07:05". */
export const clockText = (ms: number) => new Date(ms).toTimeString().slice(0, 5);
