import type { MachineMark, MachineProc, MachineState } from '../../../shared/protocol';
import { fmtBytes, fmtGb, fmtRate, storyLine } from '../../../shared/machine';
import { h } from '../../ui/dom';
import type { TileId } from './tiles';

// What opens under an infographic tile: that part of the machine in full, and the programs that
// weighed on it at its last pin (where they came from and what to change).

const row = (k: string, v: string) => h('tr', {}, h('th', {}, k), h('td', {}, v));
const table = (...rows: HTMLElement[]) => h('table.machine-spec', {}, ...rows);

/** The programs at the newest pin of these kinds, with their stories. */
function lastProcs(s: MachineState, kinds: MachineMark['kind'][], what: (p: MachineProc) => string): HTMLElement[] {
  const m = [...(s.marks ?? [])].reverse().find((x) => kinds.includes(x.kind) && x.procs?.length);
  if (!m) return [];
  return [
    h('p.machine-note', {}, `At pin ${m.n} (${m.label}):`),
    h('ol.machine-story', {}, ...m.procs!.map((p) => h('li', {}, h('b', {}, what(p)), ' ', storyLine(p), ...(p.advice ? [h('div.machine-story__advice', {}, `→ ${p.advice}`)] : [])))),
  ];
}

export function details(id: TileId, s: MachineState): HTMLElement[] {
  const spec = s.spec;
  if (id === 'cpu')
    return [
      table(row('Processor', spec ? `${spec.cpu} · ${spec.threads} threads` : `${s.cores} threads`), row('System', spec?.os ?? '…'), row('Busy now', `${s.cpu}%`), row('Workers', `${s.workers}${s.limit !== undefined ? ` of ${s.limit}` : ''}`)),
      ...lastProcs(s, ['cpu', 'workers'], (p) => `${Math.round(p.cpu)}%`),
    ];
  if (id.startsWith('gpu')) {
    const g = s.gpus?.[Number(id.slice(3))];
    if (!g) return [];
    return [
      table(
        row('Card', g.name),
        row('Busy', `${g.util}%`),
        row('Video memory', g.memTotal ? `${fmtGb(g.memUsed)} of ${fmtGb(g.memTotal)}` : `${fmtBytes(g.memUsed)} in use`),
        ...(g.temp !== undefined ? [row('Temperature', `${g.temp} °C`)] : []),
        ...(g.power !== undefined ? [row('Power', `${g.power}${g.powerLimit ? ` of ${g.powerLimit}` : ''} W`)] : []),
        ...(g.fan !== undefined ? [row('Fan', `${g.fan}%`)] : []),
      ),
      ...(s.gpuProcs?.length ? [h('p.machine-note', {}, 'On the GPUs now:'), h('ol.machine-mark__procs', {}, ...s.gpuProcs.map((p) => h('li', {}, h('span', {}, p.name), h('span', {}, `${p.util}% GPU`), h('span', {}, fmtBytes(p.mem)))))] : []),
    ];
  }
  if (id === 'ram')
    return [
      table(
        row('In use', `${fmtGb(s.memUsed)} of ${fmtGb(s.memTotal)}`),
        ...(s.memory ? [row('Commit', `${s.memory.commitPct}% (RAM and page file promised to programs)`), row('Paging', `${s.memory.pagesPerSec} hard page faults/s`)] : []),
      ),
      ...lastProcs(s, ['mem'], (p) => fmtBytes(p.mem)),
    ];
  if (id === 'disk')
    return [
      table(
        ...(s.disk ?? []).map((d) => row(`Disk ${d.name}`, `${d.busy}% busy · ${d.queue} waiting · read ${fmtRate(d.readBps)} · write ${fmtRate(d.writeBps)}`)),
        ...(spec?.disks ?? []).map((d) => row(`Drive ${d.id}`, `${fmtGb(d.free)} free of ${fmtGb(d.size)}${d.size && d.free / d.size < 0.1 ? ' · low' : ''}`)),
      ),
      ...lastProcs(s, ['disk'], (p) => (p.io !== undefined ? `${fmtRate(p.io)}` : '')),
    ];
  return s.net ? [table(row('Received', fmtRate(s.net.rxBps)), row('Sent', fmtRate(s.net.txBps)))] : [];
}
