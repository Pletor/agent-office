// What the office's machine says (see MachineState), for the hire dialogs, the queue and the monitor on the wall.

import type { MachineMark, MachineState } from './protocol.js';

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
  const procs = m.procs ? m.procs.slice(0, n).map((p) => `${p.name} ${m.kind === 'mem' ? fmtBytes(p.mem) : `${Math.round(p.cpu)}%`}`) : ['…'];
  return [`${time} ${m.label}`, ...procs].join(' · ');
}
