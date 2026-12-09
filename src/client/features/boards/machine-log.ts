import type { MachineMark, MachineSpec } from '../../../shared/protocol';
import { fmtGb, markLine } from '../../../shared/machine';

// The machine monitor's pins and its log: a numbered pin on the graph where something happened, and
// the same number under the graphs with what was running on the machine then.

export const FONT = 'Nunito, ui-rounded, system-ui, sans-serif';
export const INK = '#1b1d2e';
export const MUTED = '#9aa0b8';
export const PANEL = '#25283d';

/** A pin's color: the CPU's and memory's are white, the workers' violet, the doctor's blue. */
export function pinColor(m: MachineMark): string {
  return m.kind === 'workers' ? '#b69cff' : m.kind === 'doctor' ? '#4cc9f0' : '#ffffff';
}

/** What the machine is, on one line: "AMD Ryzen 7 7700 · 16 threads · 63 GB RAM · RTX 4070 SUPER". */
export function specLine(s: MachineSpec): string {
  const gpus = (s.gpus ?? []).map((g) => g.name.replace(/^(NVIDIA|AMD|Intel\(R\)) (GeForce )?/i, '')).join(' + ');
  return [s.cpu.replace(/\s*\d+-Core Processor$/i, ''), `${s.threads} threads`, `${fmtGb(s.mem)} RAM`, gpus].filter(Boolean).join(' · ');
}

/** `text` cut with an ellipsis to fit `w` px in the current font. */
export function fit(g: CanvasRenderingContext2D, text: string, w: number): string {
  if (g.measureText(text).width <= w) return text;
  let t = text;
  while (t.length > 1 && g.measureText(`${t}…`).width > w) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}

/** A numbered pin, centered on (x, y). */
export function drawPin(g: CanvasRenderingContext2D, x: number, y: number, n: number, color: string) {
  g.fillStyle = color;
  g.beginPath();
  g.arc(x, y, 13, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = INK;
  g.font = `900 ${n > 99 ? 13 : 17}px ${FONT}`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(String(n), x, y + 1);
  g.textBaseline = 'alphabetic';
}

/** The pins on one graph: a thin line down from each, at the reading `xOf` puts it (skipped when it's off the graph). */
export function drawGraphPins(g: CanvasRenderingContext2D, marks: MachineMark[], xOf: (m: MachineMark) => number | undefined, top: number, bottom: number) {
  const stacked = new Map<number, number>();
  for (const m of marks) {
    const x = xOf(m);
    if (x === undefined) continue;
    // Two pins on one reading stack instead of hiding each other.
    const k = stacked.get(x) ?? 0;
    stacked.set(x, k + 1);
    const y = top + 13 + k * 28;
    g.strokeStyle = pinColor(m);
    g.globalAlpha = 0.7;
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x, bottom);
    g.stroke();
    g.globalAlpha = 1;
    drawPin(g, x, y, m.n, pinColor(m));
  }
}

/** The log under the graphs: the latest `rows` pins, one line each, newest at the bottom. */
export function drawLog(g: CanvasRenderingContext2D, marks: MachineMark[], x: number, y: number, w: number, h: number, rows = 3) {
  g.fillStyle = PANEL;
  g.beginPath();
  g.roundRect(x, y, w, h, 18);
  g.fill();
  g.textAlign = 'left';
  const line = h / rows;
  if (!marks.length) {
    g.fillStyle = MUTED;
    g.font = `700 22px ${FONT}`;
    g.fillText(fit(g, 'No events yet: a pin goes up when the CPU or memory gets busier, or workers come and go', w - 40), x + 20, y + h / 2 + 8);
    return;
  }
  marks.slice(-rows).forEach((m, i) => {
    const cy = y + line * i + line / 2;
    drawPin(g, x + 30, cy, m.n, pinColor(m));
    g.fillStyle = '#ffffff';
    g.font = `700 23px ${FONT}`;
    g.textAlign = 'left';
    g.fillText(fit(g, markLine(m, 4), w - 70), x + 54, cy + 8);
  });
}
