import './ui.css';
import type { MachineMark } from '../../../shared/protocol';
import { fmtBytes, fmtGb, markLine } from '../../../shared/machine';
import type { Net } from '../../net';
import { store } from '../../state';
import { h, openModal } from '../../ui/dom';
import { doctor } from './doctor';
import { hardware } from './hw';

const KIND = { cpu: 'CPU', mem: 'Memory', workers: 'Workers', doctor: 'Doctor' } as const;

/** The machine monitor's window: what the machine is, the doctor, the hardware now, and every pin with the five busiest programs then. */
export function openMachine(net: Net) {
  const body = h('div.body.machine-body');
  const el = h('div.modal.machine', { role: 'dialog', 'aria-label': 'This machine' }, h('header', {}, h('h2', {}, '🖥️ This machine')), body);

  const row = (k: string, v: string) => h('tr', {}, h('th', {}, k), h('td', {}, v));
  const mark = (m: MachineMark) =>
    h(
      'li.machine-mark',
      { class: `machine-mark--${m.kind}` },
      h('div.machine-mark__head', {}, h('span.machine-mark__pin', {}, String(m.n)), h('b', {}, markLine({ ...m, procs: [] })), h('span.machine-mark__kind', {}, KIND[m.kind])),
      m.procs
        ? m.procs.length
          ? h('ol.machine-mark__procs', {}, ...m.procs.map((p) => h('li', {}, h('span', {}, p.name), h('span', {}, `${Math.round(p.cpu)}% CPU`), h('span', {}, fmtBytes(p.mem)))))
          : h('p.machine-note', {}, 'Couldn’t see what was running.')
        : h('p.machine-note', {}, 'Looking up what was running…'),
    );

  const render = () => {
    const s = store.machine;
    const spec = s.spec;
    const marks = [...(s.marks ?? [])].reverse();
    body.replaceChildren(
      spec
        ? h(
            'table.machine-spec',
            {},
            row('Processor', `${spec.cpu} · ${spec.threads} threads`),
            row('Memory', fmtGb(spec.mem)),
            row('System', spec.os),
            ...(spec.gpus ?? []).map((g) => row('Graphics', g.mem ? `${g.name} · ${fmtGb(g.mem)}` : g.name)),
            ...(spec.disks ?? []).map((d) => row(`Disk ${d.id}`, `${fmtGb(d.free)} free of ${fmtGb(d.size)}`)),
          )
        : h('p.machine-note', {}, 'Reading what the machine is…'),
      h('h3', {}, '🩺 Doctor'),
      ...doctor(s.doctor, () => net.send({ t: 'machine.doctor' })),
      h('h3', {}, 'Hardware now'),
      ...hardware(s),
      h('h3', {}, 'What happened'),
      marks.length ? h('ul.machine-marks', {}, ...marks.map(mark)) : h('p.machine-note', {}, 'Nothing yet: a pin goes up when the CPU or memory gets busier, or workers come and go.'),
    );
  };

  const off = store.on('machine', render);
  openModal(el, { doing: '🖥️ at the machine monitor', onClose: off });
  render();
}
