import type { MachineState } from '../../../shared/protocol';
import { fmtBytes, fmtGb, fmtRate } from '../../../shared/machine';
import { h } from '../../ui/dom';

const row = (k: string, v: string) => h('tr', {}, h('th', {}, k), h('td', {}, v));

/** The hardware now: each GPU, each disk, the network, paging and the programs on the GPUs. */
export function hardware(s: MachineState): HTMLElement[] {
  const rows = [
    ...(s.gpus ?? []).map((g) =>
      row(
        `GPU ${g.name.replace(/^(NVIDIA|AMD|Intel\(R\)) (GeForce )?/i, '')}`,
        [
          `${g.util}% busy`,
          g.memTotal ? `VRAM ${fmtGb(g.memUsed)} of ${fmtGb(g.memTotal)}` : `${fmtBytes(g.memUsed)} in use`,
          g.temp !== undefined ? `${g.temp} °C` : '',
          g.power !== undefined ? `${g.power}${g.powerLimit ? ` of ${g.powerLimit}` : ''} W` : '',
          g.fan !== undefined ? `fan ${g.fan}%` : '',
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    ),
    ...(s.disk ?? []).map((d) => row(`Disk ${d.name}`, `${d.busy}% busy · ${d.queue} waiting · read ${fmtRate(d.readBps)} · write ${fmtRate(d.writeBps)}`)),
    ...(s.net ? [row('Network', `↓ ${fmtRate(s.net.rxBps)} · ↑ ${fmtRate(s.net.txBps)}`)] : []),
    ...(s.memory ? [row('Paging', `${s.memory.pagesPerSec} hard faults/s · commit ${s.memory.commitPct}%`)] : []),
  ];
  if (!rows.length) return [h('p.machine-note', {}, 'Reading the hardware…')];
  const out: HTMLElement[] = [h('table.machine-spec', {}, ...rows)];
  if (s.gpuProcs?.length) {
    out.push(
      h('h3', {}, 'On the GPU'),
      h('ol.machine-mark__procs.machine-gpu', {}, ...s.gpuProcs.map((p) => h('li', {}, h('span', {}, p.name), h('span', {}, `${p.util}% GPU`), h('span', {}, fmtBytes(p.mem))))),
    );
  }
  return out;
}
