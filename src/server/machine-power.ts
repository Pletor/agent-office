import type { MachineGpu, MachinePower } from '../shared/protocol.js';

// What the machine draws from the wall and what that costs: the CPU package (RAPL) and the NVIDIA
// cards are measured, the rest of the machine is an estimate, and the power supply's loss is added
// on top. Pure apart from the readings it is given, so the day's sums are tested without a machine.

export interface PowerConfig {
  /** Watts for everything not measured: board, RAM, disks, fans. */
  rest: number;
  /** The power supply's efficiency, 0-1. */
  eff: number;
  /** Price of a kWh, and its currency. */
  price: number;
  currency: string;
}

const num = (v: string | undefined, def: number, ok: (n: number) => boolean) => {
  const n = v === undefined || v.trim() === '' ? NaN : Number(v);
  return Number.isFinite(n) && ok(n) ? n : def;
};

export function powerConfig(env: NodeJS.ProcessEnv = process.env): PowerConfig {
  return {
    rest: num(env.AGENT_OFFICE_POWER_REST_W, 40, (n) => n >= 0),
    eff: num(env.AGENT_OFFICE_POWER_PSU_EFF, 0.9, (n) => n > 0 && n <= 1),
    price: num(env.AGENT_OFFICE_POWER_PRICE, 6, (n) => n >= 0),
    currency: env.AGENT_OFFICE_POWER_CURRENCY?.trim() || 'Kč',
  };
}

/** Watts of the CPU package between two RAPL readings, [energy in picowatt-hours, time in 100 ns]. */
export function raplWatts(prev: [number, number] | undefined, cur: [number, number]): number | undefined {
  if (!prev) return undefined;
  const dt = (cur[1] - prev[1]) / 1e7;
  const dE = cur[0] - prev[0];
  // pWh → Wh is 1e-12, Wh over seconds → W is ×3600.
  return dt > 0 && dE >= 0 ? (dE * 3600) / 1e12 / dt : undefined;
}

/** Points on the tile's line: the last five minutes, like the other tiles. */
const HISTORY = 60;
const HOUR = 3_600_000;
/** A longer gap between readings (sleep, a stalled loop) isn't counted as energy. */
const MAX_GAP = 60_000;
/** shortcut: RAPL gives no CPU power limit, so the tile's top is the highest CPU reading seen, at least this; a CPU limit reading would be better. */
const CPU_FLOOR_W = 65;

const sameDay = (a: number, b: number) => {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
};
const midnight = (at: number) => new Date(at).setHours(0, 0, 0, 0);

export class PowerMeter {
  private last?: { at: number; wall: number };
  private wh = 0;
  private since = 0;
  /** The last hour's readings [at, wall W], for "at this rate". */
  private hour: [number, number][] = [];
  private history: number[] = [];
  private cpuPeak = 0;
  private now?: MachinePower;

  constructor(private cfg: PowerConfig = powerConfig()) {}

  /** A reading: CPU watts (when measured) and the cards (those with a power reading count). */
  sample(at: number, cpu: number | undefined, gpus: MachineGpu[] = []) {
    const cards = gpus.filter((g) => g.power !== undefined).map((g) => ({ name: g.name, power: g.power!, ...(g.powerLimit ? { limit: g.powerLimit } : {}) }));
    if (cpu === undefined && !cards.length) return;
    const { rest, eff, price, currency } = this.cfg;
    const measured = (cpu ?? 0) + cards.reduce((n, g) => n + g.power, 0);
    const wall = (measured + rest) / eff;
    if (!this.last || !sameDay(this.last.at, at)) {
      this.wh = 0;
      this.since = this.last ? midnight(at) : at;
    } else if (at - this.last.at <= MAX_GAP && at > this.last.at) {
      this.wh += (this.last.wall * (at - this.last.at)) / HOUR;
    }
    this.last = { at, wall };
    this.hour.push([at, wall]);
    while (this.hour[0][0] < at - HOUR) this.hour.shift();
    this.history.push(Math.round(wall));
    if (this.history.length > HISTORY) this.history.shift();
    if (cpu !== undefined) this.cpuPeak = Math.max(this.cpuPeak, cpu);
    const avg = this.hour.reduce((n, [, w]) => n + w, 0) / this.hour.length;
    const perDay = (avg * 24 * price) / 1000;
    const r = (n: number) => Math.round(n * 100) / 100;
    this.now = {
      ...(cpu !== undefined ? { cpu: Math.round(cpu) } : {}),
      gpus: cards,
      rest,
      eff,
      wall: Math.round(wall),
      max: Math.round(((cpu !== undefined ? Math.max(this.cpuPeak, CPU_FLOOR_W) : 0) + cards.reduce((n, g) => n + (g.limit ?? g.power), 0) + rest) / eff),
      history: this.history.slice(),
      price,
      currency,
      todayKwh: Math.round(this.wh) / 1000,
      todayCost: r((this.wh / 1000) * price),
      since: this.since,
      avgW: Math.round(avg),
      avgSince: this.hour[0][0],
      perDay: r(perDay),
      perMonth: r(perDay * 30),
    };
  }

  state(): MachinePower | undefined {
    return this.now;
  }
}
