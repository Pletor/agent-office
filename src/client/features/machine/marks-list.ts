import { MARK_SECTIONS, type MachineMark, type MarkSection } from '../../../shared/protocol';
import { fmtBytes, fmtRate, storyLine } from '../../../shared/machine';
import { h } from '../../ui/dom';
import { listWindow } from './tiles';

// Every pin of one section (CPU, GPU, memory, disk, the office's own), newest first, up to 1000: a tab
// each, a list that draws only the rows in view and asks the office for more as it scrolls
// (/api/machine/marks), and the chosen pin told in full beside it.

const NAME: Record<MarkSection, string> = { cpu: 'CPU', gpu: 'GPU', mem: 'Memory', disk: 'Disk', office: 'Office actions' };
const ROW_H = 52;
const PAGE = 200;
const time = (at: number) => new Date(at).toLocaleString([], { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
/** The section a mark is in (server/machine-history.ts sectionOf). */
export const sectionOf = (m: Pick<MachineMark, 'kind'>): MarkSection => (m.kind === 'workers' ? 'cpu' : m.kind === 'doctor' ? 'office' : m.kind);

const idOf = (m: MachineMark) => `${m.at}|${m.n}`;
const weight = (m: MachineMark, p: NonNullable<MachineMark['procs']>[number]) =>
  m.kind === 'mem' ? fmtBytes(p.mem) : m.kind === 'disk' ? (p.io !== undefined ? fmtRate(p.io) : '') : m.kind === 'gpu' ? (p.gpu !== undefined ? `${p.gpu}% GPU` : '') : `${Math.round(p.cpu)}%`;

export class MarksList {
  readonly el = h('section.machine-list');
  private tabs = h('div.machine-list__tabs', { role: 'tablist' });
  private view = h('div.machine-list__view');
  private spacer = h('div.machine-list__spacer');
  private rows = h('ol.machine-list__rows');
  private detail = h('div.machine-list__detail');
  private section: MarkSection = 'cpu';
  private marks: MachineMark[] = [];
  private total = 0;
  private loading = false;
  /** The chosen pin, by idOf: pin numbers start again at 1 when the office does. */
  private chosen?: string;
  private drawn = '';
  private newest = new Map<MarkSection, number>();
  private frame = 0;

  constructor() {
    this.tabs.replaceChildren(...MARK_SECTIONS.map((s) => h('button.machine-list__tab', { type: 'button', role: 'tab', 'data-section': s, onclick: () => this.show(s) }, NAME[s])));
    this.spacer.append(this.rows);
    this.view.append(this.spacer);
    this.view.addEventListener('scroll', () => {
      if (!this.frame) this.frame = requestAnimationFrame(() => ((this.frame = 0), this.draw()));
    });
    this.el.append(this.tabs, h('div.machine-list__body', {}, this.view, this.detail));
    this.show('cpu');
  }

  /** New pins came with the machine's state: the open section loads again if one of them is its. */
  update(latest: MachineMark[]) {
    const by = new Map<MarkSection, number>();
    for (const m of latest) by.set(sectionOf(m), Math.max(by.get(sectionOf(m)) ?? 0, m.n));
    const was = this.newest.get(this.section);
    this.newest = by;
    if (was !== undefined && by.get(this.section) !== was) void this.load(true);
  }

  private show(s: MarkSection) {
    this.section = s;
    this.chosen = undefined;
    for (const b of this.tabs.children) b.setAttribute('aria-selected', String((b as HTMLElement).dataset.section === s));
    this.view.scrollTop = 0;
    void this.load(true);
  }

  private async load(fresh: boolean) {
    if (this.loading && !fresh) return;
    this.loading = true;
    const section = this.section;
    try {
      const q = new URLSearchParams({ section, offset: String(fresh ? 0 : this.marks.length), limit: String(PAGE) });
      const res = await fetch(`/api/machine/marks?${q}`, { credentials: 'same-origin' });
      if (!res.ok || section !== this.section) return;
      const page = (await res.json()) as { total: number; marks: MachineMark[] };
      this.marks = fresh ? page.marks : [...this.marks, ...page.marks];
      this.total = page.total;
      this.drawn = '';
      this.draw();
    } finally {
      this.loading = false;
    }
  }

  /** The rows in view, and the next page once the end is near. */
  private draw() {
    this.spacer.style.height = `${this.marks.length * ROW_H}px`;
    const { from, to } = listWindow(this.view.scrollTop, this.view.clientHeight || 400, ROW_H, this.marks.length);
    const key = `${this.section}|${from}|${to}|${this.marks.length}|${this.chosen}`;
    if (key !== this.drawn) {
      this.drawn = key;
      this.rows.style.transform = `translateY(${from * ROW_H}px)`;
      this.rows.replaceChildren(...this.marks.slice(from, to).map((m) => this.row(m)));
    }
    if (!this.marks.length) this.detail.replaceChildren(h('p.machine-note', {}, `No ${NAME[this.section]} pins yet.`));
    else if (this.chosen === undefined) this.choose(idOf(this.marks[0]));
    if (to >= this.marks.length - 20 && this.marks.length < this.total) void this.load(false);
  }

  private row(m: MachineMark): HTMLElement {
    const top = m.procs?.[0];
    return h(
      'li.machine-list__row',
      { class: `machine-mark--${m.kind}${idOf(m) === this.chosen ? ' machine-list__row--chosen' : ''}`, style: `height:${ROW_H}px`, onclick: () => this.choose(idOf(m)) },
      h('div.machine-list__line', {}, h('span.machine-mark__pin', {}, String(m.n)), h('b', {}, m.label), h('span.machine-mark__kind', {}, time(m.at))),
      h('div.machine-list__sub', {}, m.advice ?? (top ? `${weight(m, top)} ${storyLine(top)}` : m.procs ? 'Couldn’t see what was running.' : 'Looking up what was running…')),
    );
  }

  private choose(id: string) {
    this.chosen = id;
    const m = this.marks.find((x) => idOf(x) === id);
    this.drawn = '';
    if (m)
      this.detail.replaceChildren(
        h('h4', {}, `${m.n} · ${m.label}`),
        h('p.machine-note', {}, time(m.at)),
        ...(m.advice ? [h('p.machine-doctor__advice', {}, `→ ${m.advice}`)] : []),
        m.procs?.length
          ? h('ol.machine-story', {}, ...m.procs.map((p) => h('li', {}, h('b', {}, weight(m, p)), ' ', storyLine(p), ...(p.advice ? [h('div.machine-story__advice', {}, `→ ${p.advice}`)] : []))))
          : h('p.machine-note', {}, 'No programs recorded for this pin.'),
      );
    this.draw();
  }
}
