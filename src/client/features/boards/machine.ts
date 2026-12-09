import * as THREE from 'three';
import type { MachineMark, MachineState } from '../../../shared/protocol';
import { doctorLine, fmtGb, hwLine, loadColor, markIndex, officeFull } from '../../../shared/machine';
import { drawGraphPins, drawLog, fit, FONT, INK, MUTED, PANEL, specLine } from './machine-log';

/**
 * The machine monitor on the west wall: what the machine is, how busy the CPU and memory are with
 * the last few minutes of each (and the GPU's, when it has one), the busiest disk, the network and
 * paging, what the doctor says, a numbered pin where something happened and under the graphs what
 * was running then, and how many workers the office runs of the most it takes.
 */
export class MachineTexture {
  readonly texture: THREE.CanvasTexture;
  private canvas = document.createElement('canvas');
  private ctx: CanvasRenderingContext2D;
  private drawn = '';

  constructor() {
    // The screen's own shape (MACHINE_MONITOR is 2.3 × 1.3 m).
    this.canvas.width = 920;
    this.canvas.height = 520;
    this.ctx = this.canvas.getContext('2d')!;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 8;
  }

  render(s: MachineState) {
    const key = JSON.stringify(s);
    if (key === this.drawn) return;
    this.drawn = key;
    const g = this.ctx;
    const W = this.canvas.width;
    const H = this.canvas.height;
    g.fillStyle = INK;
    g.fillRect(0, 0, W, H);
    g.textBaseline = 'alphabetic';

    // Header: what this is, and whether there's room for another worker.
    g.textAlign = 'left';
    g.fillStyle = '#ffffff';
    g.font = `900 34px ${FONT}`;
    g.fillText('🖥️ This machine', 30, 50);
    const full = officeFull(s);
    const status = !s.memTotal ? ['…', MUTED] : s.pressure ? ['⚠️ Under pressure', '#ef476f'] : full ? ['🚫 Office full', '#ffd166'] : ['✅ Room to hire', '#06d6a0'];
    g.font = `800 26px ${FONT}`;
    const tw = g.measureText(status[0]).width;
    g.fillStyle = status[1];
    roundRect(g, W - 30 - tw - 28, 14, tw + 28, 46, 23);
    g.fill();
    g.fillStyle = INK;
    g.textAlign = 'center';
    g.fillText(status[0], W - 30 - (tw + 28) / 2, 46);
    if (s.spec) {
      g.textAlign = 'left';
      g.fillStyle = MUTED;
      g.font = `700 22px ${FONT}`;
      g.fillText(fit(g, specLine(s.spec), W - 60), 30, 90);
    }

    const memPct = s.memTotal ? Math.round((s.memUsed / s.memTotal) * 100) : 0;
    const marks = s.marks ?? [];
    const gpu = s.gpus?.[0];
    // Two panels, or three with a GPU: the same 30 px gaps either way.
    const w = gpu ? 270 : 415;
    const cpuMarks = marks.filter((m) => m.kind === 'cpu' || m.kind === 'workers' || m.kind === 'doctor');
    this.panel(s.history.map((h) => h[0]), s, 30, w, 'CPU', s.cpu, s.cores ? `${s.cores} thread${s.cores === 1 ? '' : 's'}` : '', cpuMarks);
    this.panel(s.history.map((h) => h[1]), s, 60 + w, w, 'Memory', memPct, s.memTotal ? `${fmtGb(s.memUsed)} of ${fmtGb(s.memTotal)}` : '', marks.filter((m) => m.kind === 'mem'));
    if (gpu) {
      const vram = gpu.memTotal ? `VRAM ${(gpu.memUsed / 2 ** 30).toFixed(1)}/${Math.round(gpu.memTotal / 2 ** 30)} GB` : `${fmtGb(gpu.memUsed)} in use`;
      this.panel((s.gpuHistory ?? []).map((h) => h[0]), s, 90 + 2 * w, w, 'GPU', gpu.util, vram, marks.filter((m) => m.kind === 'gpu'), (s.gpuHistory ?? []).map((h) => h[1]));
    }
    // The disk, the network and paging on one line, and what the doctor says at its end.
    g.textAlign = 'left';
    g.font = `700 22px ${FONT}`;
    const doc = doctorLine(s);
    const docW = doc ? g.measureText(doc.text).width + 20 : 0;
    g.fillStyle = MUTED;
    g.fillText(fit(g, hwLine(s), W - 60 - docW), 30, 338);
    if (doc) {
      g.textAlign = 'right';
      g.fillStyle = doc.color;
      g.font = `800 22px ${FONT}`;
      g.fillText(doc.text, W - 30, 338);
    }
    drawLog(g, marks, 30, 350, W - 60, 96, 2);

    // Footer: the workers, one pip each, against the limit.
    const y = 476;
    g.textAlign = 'left';
    g.font = `800 28px ${FONT}`;
    g.fillStyle = '#ffffff';
    const label = s.limit === undefined ? `👷 ${s.workers} worker${s.workers === 1 ? '' : 's'} · no limit` : `👷 ${s.workers} of ${s.limit} workers`;
    g.fillText(label, 30, y + 10);
    if (s.limit !== undefined) {
      const x0 = 30 + g.measureText(label).width + 28;
      const room = W - 30 - x0;
      const pip = Math.min(34, room / Math.max(s.limit, s.workers));
      for (let i = 0; i < Math.max(s.limit, s.workers); i++) {
        g.fillStyle = i >= s.limit ? '#ef476f' : i < s.workers ? (full ? '#ffd166' : '#06d6a0') : '#3a3d55';
        roundRect(g, x0 + i * pip, y - 14, Math.max(2, pip - 6), 28, Math.min(8, pip / 3));
        g.fill();
      }
    }
    this.texture.needsUpdate = true;
  }

  /**
   * One gauge: its name and the percent now, a line under it, and the last few minutes as a filled
   * graph with its pins; `under` is a second, thinner line on the same graph (the GPU's memory).
   */
  private panel(history: number[], s: MachineState, x: number, w: number, name: string, pct: number, sub: string, marks: MachineMark[], under?: number[]) {
    const g = this.ctx;
    const y = 104;
    const color = loadColor(pct);
    g.fillStyle = PANEL;
    roundRect(g, x, y, w, 204, 18);
    g.fill();
    g.textAlign = 'left';
    g.fillStyle = MUTED;
    g.font = `800 26px ${FONT}`;
    g.fillText(name, x + 20, y + 34);
    g.font = `700 22px ${FONT}`;
    g.fillText(fit(g, sub, w - 40), x + 20, y + 62);
    g.textAlign = 'right';
    g.fillStyle = color;
    g.font = `900 ${w < 300 ? 44 : 56}px ${FONT}`;
    g.fillText(`${pct}%`, x + w - 20, y + (w < 300 ? 40 : 60));
    // The graph: 0-100%, the newest reading on the right.
    const gx = x + 20;
    const gy = y + 76;
    const gw = w - 40;
    const gh = 114;
    // The 90% line: past it, hiring comes with a warning.
    g.strokeStyle = '#3a3d55';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(gx, gy + gh * 0.1);
    g.lineTo(gx + gw, gy + gh * 0.1);
    g.stroke();
    if (history.length < 2) return;
    const step = gw / (history.length - 1);
    const at = (i: number) => [gx + i * step, gy + gh - (Math.max(0, Math.min(100, history[i])) / 100) * gh] as const;
    g.beginPath();
    g.moveTo(gx, gy + gh);
    for (let i = 0; i < history.length; i++) g.lineTo(...at(i));
    g.lineTo(gx + gw, gy + gh);
    g.closePath();
    g.globalAlpha = 0.28;
    g.fillStyle = color;
    g.fill();
    g.globalAlpha = 1;
    g.beginPath();
    for (let i = 0; i < history.length; i++) (i ? g.lineTo : g.moveTo).call(g, ...at(i));
    g.strokeStyle = color;
    g.lineWidth = 4;
    g.stroke();
    if (under && under.length > 1) {
      g.beginPath();
      under.forEach((v, i) => (i ? g.lineTo : g.moveTo).call(g, gx + (i * gw) / (under.length - 1), gy + gh - (Math.max(0, Math.min(100, v)) / 100) * gh));
      g.strokeStyle = '#b69cff';
      g.lineWidth = 2;
      g.stroke();
    }
    drawGraphPins(g, marks, (m) => {
      const i = markIndex(s, m.seq);
      return i < 0 ? undefined : gx + i * step;
    }, gy, gy + gh);
  }
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.roundRect(x, y, w, h, r);
}
