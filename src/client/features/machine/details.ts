import type { MachineMark, MachineProc, MachineState } from '../../../shared/protocol';
import { clockText, fmtBytes, fmtCost, fmtGb, fmtRate, storyLine } from '../../../shared/machine';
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

/** Electricity: what's measured, what's estimated, and what it costs today and at this rate. */
function power(s: MachineState): HTMLElement[] {
  const p = s.power;
  if (!p) return [];
  const cost = (n: number) => fmtCost(n, p.currency);
  const avgFor = Date.now() - p.avgSince >= 3_540_000 ? 'the last hour' : `since ${clockText(p.avgSince)}`;
  return [
    table(
      row('CPU', p.cpu !== undefined ? `${p.cpu} W · measured (RAPL, CPU package)` : 'not measured on this machine'),
      ...p.gpus.map((g) => row(g.name, `${g.power} W${g.limit ? ` of ${g.limit} W limit` : ''} · measured (nvidia-smi)`)),
      row('Rest of the machine', `${p.rest} W · estimate for board, RAM, disks and fans (AGENT_OFFICE_POWER_REST_W)`),
      row('Power supply', `${Math.round(p.eff * 100)}% efficient · estimate (AGENT_OFFICE_POWER_PSU_EFF)`),
      row('From the wall', `${p.wall} W`),
      row('Today', `${p.todayKwh.toFixed(2)} kWh · ${cost(p.todayCost)} since ${clockText(p.since)}`),
      row('At this rate', `${cost(p.perDay)} a day · ${cost(p.perMonth)} a month (30 days), at ${p.avgW} W, the average over ${avgFor}`),
      row('Price', `${cost(p.price)} per kWh (AGENT_OFFICE_POWER_PRICE, AGENT_OFFICE_POWER_CURRENCY)`),
    ),
    h('p.machine-note', {}, 'Today counts only while the office runs, in memory: it starts over at midnight and when the office restarts.'),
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
  if (id === 'power') return power(s);
  return s.net ? [table(row('Received', fmtRate(s.net.rxBps)), row('Sent', fmtRate(s.net.txBps)))] : [];
}
