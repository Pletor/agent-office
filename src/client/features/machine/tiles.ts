import type { MachineState } from '../../../shared/protocol';
import { fmtCost, fmtGb, fmtRate } from '../../../shared/machine';

// The infographic's tiles (diagram.ts), worked out without the DOM: what each says, and the line
// its sparkline draws. A tile's `key` changes only when what it shows does, so the window redraws
// only the tiles that changed.

export type TileId = 'cpu' | `gpu${number}` | 'ram' | 'disk' | 'net' | 'power';

export interface Tile {
  id: TileId;
  name: string;
  /** The big number, "42%" or "3.1 MB/s". */
  big: string;
  sub: string;
  /** The last few minutes, oldest first, 0..max. */
  series: number[];
  /** A second line under the first (VRAM under GPU use). */
  under?: number[];
  max: number;
  level: 'ok' | 'busy' | 'full';
  key: string;
}

const level = (pct: number): Tile['level'] => (pct >= 90 ? 'full' : pct >= 70 ? 'busy' : 'ok');
const keyOf = (t: Omit<Tile, 'key'>) => `${t.big}|${t.sub}|${t.level}|${t.series.length}|${t.series.at(-1)}|${t.under?.at(-1)}`;
const tile = (t: Omit<Tile, 'key'>): Tile => ({ ...t, key: keyOf(t) });

export function tilesOf(s: MachineState): Tile[] {
  const mem = s.memTotal ? Math.round((s.memUsed / s.memTotal) * 100) : 0;
  const out: Tile[] = [
    tile({ id: 'cpu', name: 'CPU', big: `${s.cpu}%`, sub: s.spec ? `${s.spec.threads} threads` : `${s.cores} threads`, series: s.history.map((h) => h[0]), max: 100, level: level(s.cpu) }),
  ];
  (s.gpus ?? []).forEach((g, i) => {
    const vram = g.memTotal ? Math.round((g.memUsed / g.memTotal) * 100) : 0;
    const first = i === 0 && s.gpuHistory?.length;
    out.push(
      tile({
        id: `gpu${i}`,
        name: (s.gpus!.length > 1 ? `GPU ${i + 1}` : 'GPU') + (g.temp !== undefined ? ` · ${g.temp} °C` : ''),
        big: `${g.util}%`,
        sub: g.memTotal ? `VRAM ${fmtGb(g.memUsed)} / ${fmtGb(g.memTotal)}` : g.name,
        series: first ? s.gpuHistory!.map((h) => h[0]) : [g.util],
        ...(first ? { under: s.gpuHistory!.map((h) => h[1]) } : {}),
        max: 100,
        level: level(Math.max(g.util, vram)),
      }),
    );
  });
  out.push(
    tile({
      id: 'ram',
      name: 'RAM',
      big: `${mem}%`,
      sub: `${fmtGb(s.memUsed)} / ${fmtGb(s.memTotal)}${s.memory && s.memory.commitPct >= 80 ? ` · commit ${s.memory.commitPct}%` : ''}`,
      series: s.history.map((h) => h[1]),
      max: 100,
      level: level(Math.max(mem, s.memory?.commitPct ?? 0)),
    }),
  );
  const io = s.ioHistory ?? [];
  if (s.disk?.length) {
    const busy = Math.max(...s.disk.map((d) => d.busy));
    const low = (s.spec?.disks ?? []).filter((d) => d.size && d.free / d.size < 0.1).map((d) => d.id);
    out.push(tile({ id: 'disk', name: 'Disks', big: `${busy}%`, sub: low.length ? `low space: ${low.join(' ')}` : `${s.disk.length} disk${s.disk.length > 1 ? 's' : ''}`, series: io.map((h) => h[0]), max: 100, level: low.length ? 'busy' : level(busy) }));
  }
  if (s.net) {
    const series = io.map((h) => h[1] + h[2]);
    out.push(tile({ id: 'net', name: 'Network', big: fmtRate(s.net.rxBps + s.net.txBps), sub: `↓ ${fmtRate(s.net.rxBps)} ↑ ${fmtRate(s.net.txBps)}`, series, max: Math.max(1, ...series), level: 'ok' }));
  }
  const p = s.power;
  if (p) out.push(tile({ id: 'power', name: '⚡ Power', big: `${p.wall} W`, sub: `≈ ${fmtCost(p.perDay, p.currency)}/day`, series: p.history, max: Math.max(1, p.max), level: level((p.wall / Math.max(1, p.max)) * 100) }));
  return out;
}

/** The rows a virtual list draws: those in view and a few either side. */
export function listWindow(scrollTop: number, viewH: number, rowH: number, total: number, overscan = 6): { from: number; to: number } {
  const from = Math.max(0, Math.floor(scrollTop / rowH) - overscan);
  const to = Math.min(total, Math.ceil((scrollTop + viewH) / rowH) + overscan);
  return { from, to: Math.max(from, to) };
}
