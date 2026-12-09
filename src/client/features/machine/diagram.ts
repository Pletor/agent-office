import type { MachineState } from '../../../shared/protocol';
import { h } from '../../ui/dom';
import { details } from './details';
import { tilesOf, type Tile, type TileId } from './tiles';

// The infographic at the top of the machine window: a tile for the CPU, each GPU, RAM, the disks, the
// network and the power drawn, each with its number and a sparkline of the last few minutes. A tile opens its details
// under the row (one at a time). Only a tile whose numbers changed is drawn again.

const COLOR = { ok: '#06d6a0', busy: '#ffd166', full: '#ef476f' } as const;
const SPARK_W = 140;
const SPARK_H = 34;

function spark(c: HTMLCanvasElement, t: Tile) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (c.width !== SPARK_W * dpr) {
    c.width = SPARK_W * dpr;
    c.height = SPARK_H * dpr;
  }
  const g = c.getContext('2d');
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, SPARK_W, SPARK_H);
  const line = (v: number[], color: string, fill: boolean) => {
    if (v.length < 2) return;
    const x = (i: number) => (i / (v.length - 1)) * SPARK_W;
    const y = (n: number) => SPARK_H - 2 - (Math.min(n, t.max) / t.max) * (SPARK_H - 4);
    g.beginPath();
    v.forEach((n, i) => (i ? g.lineTo(x(i), y(n)) : g.moveTo(x(i), y(n))));
    g.strokeStyle = color;
    g.lineWidth = 2;
    g.stroke();
    if (!fill) return;
    g.lineTo(SPARK_W, SPARK_H);
    g.lineTo(0, SPARK_H);
    g.closePath();
    g.globalAlpha = 0.18;
    g.fillStyle = color;
    g.fill();
    g.globalAlpha = 1;
  };
  line(t.series, COLOR[t.level], true);
  if (t.under) line(t.under, '#9b5de5', false);
}

export class Infographic {
  readonly el = h('section.machine-diagram');
  private row = h('div.machine-diagram__tiles');
  private more = h('div.machine-diagram__details');
  private tiles = new Map<TileId, { el: HTMLButtonElement; big: HTMLElement; sub: HTMLElement; canvas: HTMLCanvasElement; key: string }>();
  private open?: TileId;
  private state?: MachineState;
  private detailsKey = '';

  constructor() {
    this.el.append(this.row, this.more);
  }

  update(s: MachineState) {
    this.state = s;
    const list = tilesOf(s);
    if (list.map((t) => t.id).join() !== [...this.tiles.keys()].join()) {
      this.tiles.clear();
      this.row.replaceChildren(...list.map((t) => this.make(t)));
    }
    for (const t of list) {
      const v = this.tiles.get(t.id)!;
      if (v.key === t.key) continue;
      v.key = t.key;
      v.big.textContent = t.big;
      v.sub.textContent = t.sub;
      v.el.dataset.level = t.level;
      spark(v.canvas, t);
    }
    this.showDetails();
  }

  private make(t: Tile): HTMLButtonElement {
    const big = h('b.machine-tile__big');
    const sub = h('span.machine-tile__sub');
    const canvas = h('canvas.machine-tile__spark', { width: SPARK_W, height: SPARK_H, 'aria-hidden': 'true' });
    const el = h('button.machine-tile', { type: 'button', 'aria-expanded': String(this.open === t.id), onclick: () => this.toggle(t.id) }, h('span.machine-tile__name', {}, t.name), big, sub, canvas);
    this.tiles.set(t.id, { el, big, sub, canvas, key: '' });
    return el;
  }

  private toggle(id: TileId) {
    this.open = this.open === id ? undefined : id;
    for (const [k, v] of this.tiles) v.el.setAttribute('aria-expanded', String(k === this.open));
    this.detailsKey = '';
    this.showDetails();
  }

  /** The open tile's details, built again only when what they show has changed. */
  private showDetails() {
    const s = this.state;
    if (!this.open || !s) {
      this.more.replaceChildren();
      this.more.hidden = true;
      return;
    }
    const key = JSON.stringify([this.open, s.gpus, s.disk, s.net, s.memory, s.cpu, s.memUsed, s.gpuProcs, s.spec?.disks, s.power]);
    if (key === this.detailsKey) return;
    this.detailsKey = key;
    this.more.hidden = false;
    this.more.replaceChildren(...details(this.open, s));
  }
}
