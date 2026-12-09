import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PowerMeter, powerConfig, raplWatts } from '../src/server/machine-power.js';
import { tilesOf } from '../src/client/features/machine/tiles.js';
import type { MachineGpu, MachineState } from '../src/shared/protocol.js';

const cfg = powerConfig({});
const rtx: MachineGpu = { name: 'RTX 4070 SUPER', util: 10, memUsed: 0, power: 30, powerLimit: 220 };
const near = (a: number, b: number, eps = 0.01) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

test('RAPL: picowatt-hours over 100 ns ticks are watts; a first reading, no time or a counter that went back give none', () => {
  // As read on a Ryzen 7 7700: 91,520,175,000 pWh over 5.04 s.
  near(raplWatts([1e15, 1e9], [1e15 + 91_520_175_000, 1e9 + 50_414_106])!, 65.35);
  assert.equal(raplWatts(undefined, [1, 1]), undefined);
  assert.equal(raplWatts([5, 10], [6, 10]), undefined);
  assert.equal(raplWatts([5, 10], [4, 20]), undefined);
});

test('config: defaults, overrides, and bad values fall back one by one', () => {
  assert.deepEqual(cfg, { rest: 40, eff: 0.9, price: 6, currency: 'Kč' });
  assert.deepEqual(powerConfig({ AGENT_OFFICE_POWER_REST_W: '0', AGENT_OFFICE_POWER_PSU_EFF: '0.85', AGENT_OFFICE_POWER_PRICE: '0.3', AGENT_OFFICE_POWER_CURRENCY: '€' }), { rest: 0, eff: 0.85, price: 0.3, currency: '€' });
  assert.deepEqual(powerConfig({ AGENT_OFFICE_POWER_REST_W: '', AGENT_OFFICE_POWER_PSU_EFF: '0', AGENT_OFFICE_POWER_PRICE: 'x', AGENT_OFFICE_POWER_CURRENCY: ' ' }), cfg);
  assert.equal(powerConfig({ AGENT_OFFICE_POWER_PSU_EFF: '1.2' }).eff, 0.9);
});

test('nothing measured, no power: an integrated GPU without a power reading counts for nothing', () => {
  const m = new PowerMeter(cfg);
  m.sample(Date.now(), undefined, [{ name: 'Radeon', util: 5, memUsed: 0 }]);
  assert.equal(m.state(), undefined);
});

test('wall watts: (CPU + cards + rest) / efficiency; the CPU or the cards alone are enough', () => {
  const both = new PowerMeter(cfg);
  both.sample(0, 65, [rtx, { name: 'Radeon', util: 5, memUsed: 0 }]);
  const s = both.state()!;
  assert.equal(s.wall, 150); // (65 + 30 + 40) / 0.9
  assert.equal(s.cpu, 65);
  assert.deepEqual(s.gpus, [{ name: 'RTX 4070 SUPER', power: 30, limit: 220 }]);
  assert.equal(s.max, 361); // (65 floor + 220 + 40) / 0.9

  const gpuOnly = new PowerMeter(cfg);
  gpuOnly.sample(0, undefined, [rtx]);
  assert.equal(gpuOnly.state()!.cpu, undefined);
  assert.equal(gpuOnly.state()!.wall, 78);

  const cpuOnly = new PowerMeter({ ...cfg, rest: 0, eff: 1 });
  cpuOnly.sample(0, 88);
  assert.equal(cpuOnly.state()!.wall, 88);
  assert.deepEqual(cpuOnly.state()!.gpus, []);
});

test('today: watts over time in kWh and money, gaps not counted, starting over at local midnight', () => {
  const m = new PowerMeter({ rest: 0, eff: 1, price: 6, currency: 'Kč' });
  const start = new Date(2026, 11, 9, 22, 0, 0).getTime();
  for (let i = 0; i <= 720; i++) m.sample(start + i * 5_000, 1000); // 1 kW for an hour
  let s = m.state()!;
  near(s.todayKwh, 1);
  near(s.todayCost, 6);
  assert.equal(s.since, start);
  assert.equal(s.avgW, 1000);
  near(s.perDay, 144);
  near(s.perMonth, 4320);
  assert.equal(s.history.length, 60);

  m.sample(start + 3_600_000 + 30 * 60_000, 1000); // half an hour asleep
  near(m.state()!.todayKwh, 1);

  const after = new Date(2026, 11, 10, 0, 0, 5).getTime();
  m.sample(after, 500);
  s = m.state()!;
  assert.equal(s.todayKwh, 0);
  assert.equal(s.since, new Date(2026, 11, 10).getTime());
  m.sample(after + 3_600_000 / 2, 500);
  near(m.state()!.todayKwh, 0); // a 30 min gap again
  m.sample(after + 3_600_000 / 2 + 36_000, 500);
  near(m.state()!.todayKwh, 0.005); // 500 W for 36 s
});

test('the hour average forgets readings older than an hour', () => {
  const m = new PowerMeter({ rest: 0, eff: 1, price: 6, currency: 'Kč' });
  for (let i = 0; i <= 720; i++) m.sample(i * 5_000, 100);
  for (let i = 721; i <= 1441; i++) m.sample(i * 5_000, 300);
  assert.equal(m.state()!.avgW, 300);
});

test('the power tile: watts, cost a day, coloured against its top; no tile without power', () => {
  const s = { seq: 1, cpu: 1, memUsed: 1, memTotal: 2, cores: 1, workers: 0, history: [] } as unknown as MachineState;
  assert.ok(!tilesOf(s).some((t) => t.id === 'power'));
  const m = new PowerMeter(cfg);
  m.sample(0, 65, [rtx]);
  const t = tilesOf({ ...s, power: m.state() }).at(-1)!;
  assert.equal(t.id, 'power');
  assert.equal(t.big, '150 W');
  assert.equal(t.sub, '≈ 21.6 Kč/day');
  assert.equal(t.level, 'ok');
});
