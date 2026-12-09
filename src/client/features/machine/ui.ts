import './ui.css';
import type { Net } from '../../net';
import { store } from '../../state';
import { h, openModal } from '../../ui/dom';
import { Infographic } from './diagram';
import { doctor } from './doctor';
import { MarksList } from './marks-list';

/**
 * The machine monitor's window, three quarters of the screen: the hardware as tiles at the top (each
 * opens its details), the doctor, and every pin by section. Each part is drawn again only when what
 * it shows has changed, so an open window costs the CPU next to nothing.
 */
export function openMachine(net: Net) {
  const tiles = new Infographic();
  const doc = h('section.machine-doctor');
  const list = new MarksList();
  const body = h('div.body.machine-body', {}, tiles.el, h('h3', {}, '🩺 Doctor'), doc, h('h3', {}, 'What happened'), list.el);
  const el = h('div.modal.machine', { role: 'dialog', 'aria-label': 'This machine' }, h('header', {}, h('h2', {}, '🖥️ This machine')), body);

  let doctorKey = '';
  const render = () => {
    const s = store.machine;
    tiles.update(s);
    const key = JSON.stringify(s.doctor ?? null);
    if (key !== doctorKey) {
      doctorKey = key;
      doc.replaceChildren(...doctor(s.doctor, () => net.send({ t: 'machine.doctor' })));
    }
    list.update(s.marks ?? []);
  };

  const off = store.on('machine', render);
  openModal(el, { doing: '🖥️ at the machine monitor', onClose: off });
  render();
}
