import type { DoctorState } from '../../../shared/protocol';
import { h } from '../../ui/dom';

const KIND = { cpu: 'CPU', memory: 'Memory', paging: 'Paging', vram: 'Video memory', gpu: 'GPU', 'disk-busy': 'Disk', 'disk-space': 'Disk space', runaway: 'Runaway', orphan: 'Orphan' } as const;
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The doctor: what's wrong and what to do, what it did, and a button to hand the machine to a worker. */
export function doctor(d: DoctorState | undefined, ask: () => void): HTMLElement[] {
  if (!d) return [h('p.machine-note', {}, 'The doctor starts once the office is open…')];
  const button = h('button.btn.machine-doctor__ask', { type: 'button', onclick: ask, ...(d.escalate && !d.task ? {} : { disabled: true }) }, '🩺 Ask the doctor');
  return [
    h(
      'div.machine-doctor__bar',
      {},
      h('span.machine-note', {}, `${d.auto ? 'Turns the office’s own busy processes down, and stops its runaways and orphans, by itself' : 'Doesn’t stop anything by itself (AGENT_OFFICE_DOCTOR=off)'}. ${d.task ? `Its task: ${d.task}.` : d.escalate ? 'A worker looks at what lasts.' : 'Doesn’t queue workers (AGENT_OFFICE_DOCTOR_ESCALATE=off).'}`),
      button,
    ),
    d.findings.length
      ? h(
          'ul.machine-marks',
          {},
          ...d.findings.map((f) =>
            h(
              'li.machine-mark',
              { class: `machine-doctor__finding--${f.severity}` },
              h('div.machine-mark__head', {}, h('b', {}, f.evidence), h('span.machine-mark__kind', {}, `${KIND[f.kind]} · since ${time(f.since)}`)),
              h('p.machine-doctor__advice', {}, f.advice),
            ),
          ),
        )
      : h('p.machine-note', {}, '✅ Nothing wrong: the CPU, memory, GPUs and disks are all within bounds.'),
    ...(d.actions.length ? [h('ol.machine-doctor__log', {}, ...[...d.actions].reverse().map((a) => h('li', { class: `machine-doctor__log--${a.kind}` }, `${time(a.at)} ${a.text}`)))] : []),
  ];
}
