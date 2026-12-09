import type { MachineDisk, MachineGpu, MachineGpuProc } from '../shared/protocol.js';

// What the two samplers print (machine-samplers.ts), turned into the machine's hardware now. Pure:
// every function here takes what was read and gives numbers, so all of it is tested without a machine.

/** A process as the Windows sampler sees it: by pid, with its parent and start, and how busy it is. */
export interface ProcRow {
  pid: number;
  ppid: number;
  /** Image name without ".exe" (Windows' process counter names). */
  name: string;
  /** When it started, as a Windows FILETIME (100 ns since 1601): with the pid, which process this is. */
  created: number;
  /** Percent of one core, 0-100 per core it keeps busy. */
  core: number;
  /** Private working set, bytes. */
  mem: number;
  /** Bytes a second of I/O (disk, network and devices). */
  io?: number;
}

/**
 * One line of the Windows sampler. Cumulative counters come raw (the formatted classes make WMI wait
 * a moment on every query), and the deltas are taken here. `t` is the reading's time in 100 ns.
 */
export interface WinFrame {
  t: number;
  /** Committed bytes, commit limit, available bytes, pages (cumulative). */
  mem?: [number, number, number, number];
  /** Disk name, idle time (cumulative 100 ns), queue now, bytes read, bytes written (cumulative). */
  disk?: [string, number, number, number, number][];
  /** Bytes received, bytes sent (cumulative), bandwidth. */
  net?: [number, number, number][];
  /** GPU adapter instance, dedicated and shared bytes in use. */
  vram?: [string, number, number][];
  /** 100 ns since the last engine reading, and each engine instance that was busy since: [name, busy 100 ns]. */
  eng?: [number, [string, number][]];
  /** GPU process memory instance, bytes it has in video memory now (LocalUsage: DedicatedUsage can say 25 GB on a 12 GB card). */
  gpm?: [string, number][];
  /** pid, parent pid, name, processor time (cumulative 100 ns), start (FILETIME), private working set, I/O bytes (cumulative). */
  procs?: [number, number, string, number, number, number, number?][];
  /** The busiest processes' command lines, [pid, command line]: for the kind of work, never sent on. */
  cmd?: [number, string][];
  /** The CPU package's energy (cumulative picowatt-hours, RAPL) and its own time in 100 ns; missing where Windows has no energy meter. */
  rapl?: [number, number];
  /** How long the reading took, ms. */
  ms?: number;
}

export interface Hardware {
  gpus?: MachineGpu[];
  gpuProcs?: MachineGpuProc[];
  disk?: MachineDisk[];
  net?: { rxBps: number; txBps: number };
  memory?: { commitPct: number; pagesPerSec: number };
}

const clamp = (v: number) => Math.max(0, Math.min(100, Math.round(v)));
/** A cumulative counter's rate a second, 0 when it went backwards (a counter reset) or no time passed. */
const perSec = (now: number, was: number, dt100ns: number) => (dt100ns > 0 && now >= was ? ((now - was) * 1e7) / dt100ns : 0);

/** "pid_123_luid_0x00000000_0x00014305_phys_0_eng_0_engtype_3D" → its pid, adapter and engine type. */
export function parseEngine(name: string): { pid: number; luid: string; type: string } | undefined {
  const m = /^pid_(\d+)_luid_0x[0-9a-f]+_(0x[0-9a-f]+)_phys_\d+(?:_eng_\d+_engtype_(.*))?$/i.exec(name);
  return m ? { pid: Number(m[1]), luid: m[2].toLowerCase(), type: m[3] ?? '' } : undefined;
}

/** "luid_0x00000000_0x00014305_phys_0" → "0x00014305". */
export const adapterOf = (name: string) => /luid_0x[0-9a-f]+_(0x[0-9a-f]+)/i.exec(name)?.[1].toLowerCase();

/** Busy engine time per pid and per adapter, as percents: each engine type added up, then the busiest type. */
export function engineUse(eng: WinFrame['eng']): { byPid: Map<number, number>; byLuid: Map<string, number> } {
  const pidType = new Map<string, number>();
  const luidType = new Map<string, number>();
  const [dt, rows] = eng ?? [0, []];
  for (const [name, busy] of rows) {
    const e = parseEngine(name);
    if (!e || dt <= 0) continue;
    const pct = (busy / dt) * 100;
    pidType.set(`${e.pid}|${e.type}`, (pidType.get(`${e.pid}|${e.type}`) ?? 0) + pct);
    luidType.set(`${e.luid}|${e.type}`, (luidType.get(`${e.luid}|${e.type}`) ?? 0) + pct);
  }
  const busiest = <K>(m: Map<string, number>, key: (s: string) => K) => {
    const out = new Map<K, number>();
    for (const [k, v] of m) {
      const id = key(k.split('|')[0]);
      out.set(id, Math.max(out.get(id) ?? 0, clamp(v)));
    }
    return out;
  };
  return { byPid: busiest(pidType, Number), byLuid: busiest(luidType, (s) => s) };
}

/** Processes between two readings: CPU from processor time over the time between them, per core. */
export function cookProcs(prev: WinFrame | undefined, cur: WinFrame): ProcRow[] {
  const was = new Map((prev?.procs ?? []).map(([pid, , , cpu, created, , io]) => [`${pid}@${created}`, [cpu, io ?? 0]]));
  const dt = prev ? cur.t - prev.t : 0;
  return (cur.procs ?? []).map(([pid, ppid, name, cpu, created, mem, io]) => {
    const before = was.get(`${pid}@${created}`);
    const row: ProcRow = { pid, ppid, name: name.replace(/#\d+$/, ''), created, mem, core: before === undefined || dt <= 0 ? 0 : clamp(((cpu - before[0]) / dt) * 100) };
    if (before && io !== undefined && dt > 0) row.io = Math.round(perSec(io, before[1], dt));
    return row;
  });
}

/** Physical disks, network and memory between two readings. */
export function cookWinBase(prev: WinFrame | undefined, cur: WinFrame): Pick<Hardware, 'disk' | 'net' | 'memory'> {
  const dt = prev ? cur.t - prev.t : 0;
  const out: Pick<Hardware, 'disk' | 'net' | 'memory'> = {};
  if (cur.mem) {
    const [committed, limit, , pages] = cur.mem;
    out.memory = { commitPct: limit ? clamp((committed / limit) * 100) : 0, pagesPerSec: prev?.mem ? Math.round(perSec(pages, prev.mem[3], dt)) : 0 };
  }
  if (cur.disk) {
    const before = new Map((prev?.disk ?? []).map((d) => [d[0], d]));
    out.disk = cur.disk.map(([name, idle, queue, read, write]) => {
      const b = before.get(name);
      return {
        name,
        busy: b && dt > 0 ? clamp(100 - ((idle - b[1]) / dt) * 100) : 0,
        queue,
        readBps: b ? Math.round(perSec(read, b[3], dt)) : 0,
        writeBps: b ? Math.round(perSec(write, b[4], dt)) : 0,
      };
    });
  }
  if (cur.net) {
    const sum = (rows: [number, number, number][], i: 0 | 1) => rows.reduce((n, r) => n + r[i], 0);
    out.net = prev?.net && prev.net.length === cur.net.length ? { rxBps: Math.round(perSec(sum(cur.net, 0), sum(prev.net, 0), dt)), txBps: Math.round(perSec(sum(cur.net, 1), sum(prev.net, 1), dt)) } : { rxBps: 0, txBps: 0 };
  }
  return out;
}

/** One `nvidia-smi --query-gpu=index,name,utilization.gpu,…,fan.speed --format=csv,noheader,nounits` line. */
export function parseNvidia(line: string): (MachineGpu & { index: number }) | undefined {
  const c = line.split(',').map((s) => s.trim());
  if (c.length < 11 || !/^\d+$/.test(c[0])) return undefined;
  // "[N/A]" (a laptop GPU's fan, a card without power readings) is no number.
  const n = (s: string) => (/^-?[\d.]+$/.test(s) ? Number(s) : undefined);
  const mib = (s: string) => (n(s) ?? 0) * 2 ** 20;
  const gpu: MachineGpu & { index: number } = { index: Number(c[0]), name: c[1], util: clamp(n(c[2]) ?? 0), memUsed: mib(c[4]), memTotal: mib(c[5]) };
  const extra = { temp: n(c[6]), power: n(c[7]), powerLimit: n(c[8]), fan: n(c[10]) };
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) (gpu as unknown as Record<string, number>)[k] = Math.round(v);
  return gpu;
}

/**
 * The graphics cards: NVIDIA's as nvidia-smi says, and on Windows one more for a card it doesn't see
 * (an AMD or Intel integrated GPU), from the GPU counters, named from Win32_VideoController.
 * shortcut: the counters key adapters by LUID with no name, so the NVIDIA one is the LUID whose
 * dedicated memory is nearest nvidia-smi's and the other is the busiest remaining one; a machine with
 * two non-NVIDIA cards shows only one of them.
 */
export function mergeGpus(nvidia: MachineGpu[], vram: WinFrame['vram'], byLuid: Map<string, number>, names: string[]): MachineGpu[] {
  const others = names.filter((n) => !/nvidia/i.test(n));
  if (!vram?.length || !others.length) return nvidia;
  const luids = vram.map(([name, ded, shared]) => ({ luid: adapterOf(name) ?? name, ded, shared }));
  const taken = new Set<string>();
  for (const g of nvidia) {
    const near = luids.filter((l) => !taken.has(l.luid)).sort((a, b) => Math.abs(a.ded - g.memUsed) - Math.abs(b.ded - g.memUsed))[0];
    if (near) taken.add(near.luid);
  }
  const rest = luids.filter((l) => !taken.has(l.luid)).sort((a, b) => (byLuid.get(b.luid) ?? 0) - (byLuid.get(a.luid) ?? 0) || b.ded + b.shared - (a.ded + a.shared))[0];
  return rest ? [...nvidia, { name: others[0], util: byLuid.get(rest.luid) ?? 0, memUsed: rest.ded + rest.shared }] : nvidia;
}

/** The programs busiest on the GPUs, by name (names from the latest process reading). */
export function gpuProcs(byPid: Map<number, number>, gpm: WinFrame['gpm'], names: Map<number, string>, n = 5): MachineGpuProc[] {
  const by = new Map<string, MachineGpuProc>();
  const add = (pid: number, util: number, mem: number) => {
    const name = names.get(pid) ?? (pid === 4 ? 'System' : `pid ${pid}`);
    const p = by.get(name) ?? { name, util: 0, mem: 0 };
    p.util = Math.min(100, p.util + util);
    p.mem += mem;
    by.set(name, p);
  };
  for (const [pid, util] of byPid) if (util > 0) add(pid, util, 0);
  for (const [inst, mem] of gpm ?? []) {
    const e = parseEngine(inst);
    if (e) add(e.pid, 0, mem);
  }
  return [...by.values()].filter((p) => p.util > 0 || p.mem >= 64 * 2 ** 20).sort((a, b) => b.util - a.util || b.mem - a.mem).slice(0, n);
}

// Linux: the same from /proc, read by the office itself every few seconds (no program to start).

export interface LinuxRead {
  /** ms. */
  at: number;
  meminfo: string;
  vmstat: string;
  diskstats: string;
  netdev: string;
}

/** Physical disks (sd*, nvme*n*, vd*, xvd*, not their partitions): name, sectors read and written, ms busy, in flight. */
export function parseDiskstats(text: string): [string, number, number, number, number][] {
  const out: [string, number, number, number, number][] = [];
  for (const line of text.split('\n')) {
    const c = line.trim().split(/\s+/);
    if (c.length < 13 || !/^(sd[a-z]+|nvme\d+n\d+|vd[a-z]+|xvd[a-z]+|mmcblk\d+)$/.test(c[2])) continue;
    out.push([c[2], Number(c[5]), Number(c[9]), Number(c[12]), Number(c[11])]);
  }
  return out;
}

/** Bytes received and sent on every interface but loopback. */
export function parseNetDev(text: string): [number, number] {
  let rx = 0;
  let tx = 0;
  for (const line of text.split('\n')) {
    const m = /^\s*([^:\s]+):\s*(.*)$/.exec(line);
    if (!m || m[1] === 'lo') continue;
    const c = m[2].trim().split(/\s+/).map(Number);
    rx += c[0] || 0;
    tx += c[8] || 0;
  }
  return [rx, tx];
}

const kv = (text: string, key: string) => Number(new RegExp(`^${key}:?\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0);

/** Disks, network, commit charge and major faults between two /proc readings. */
export function cookLinux(prev: LinuxRead | undefined, cur: LinuxRead): Pick<Hardware, 'disk' | 'net' | 'memory'> {
  const secs = prev ? (cur.at - prev.at) / 1000 : 0;
  const rate = (now: number, was: number) => (secs > 0 && now >= was ? Math.round((now - was) / secs) : 0);
  const limit = kv(cur.meminfo, 'CommitLimit');
  const memory = { commitPct: limit ? clamp((kv(cur.meminfo, 'Committed_AS') / limit) * 100) : 0, pagesPerSec: prev ? rate(kv(cur.vmstat, 'pgmajfault'), kv(prev.vmstat, 'pgmajfault')) : 0 };
  const before = new Map(prev ? parseDiskstats(prev.diskstats).map((d) => [d[0], d]) : []);
  const disk = parseDiskstats(cur.diskstats).map(([name, r, w, ms, inflight]) => {
    const b = before.get(name);
    return { name, busy: b && secs > 0 ? clamp((ms - b[3]) / (secs * 10)) : 0, queue: inflight, readBps: b ? rate(r, b[1]) * 512 : 0, writeBps: b ? rate(w, b[2]) * 512 : 0 };
  });
  const [rx, tx] = parseNetDev(cur.netdev);
  const [prx, ptx] = prev ? parseNetDev(prev.netdev) : [rx, tx];
  return { memory, disk, net: { rxBps: rate(rx, prx), txBps: rate(tx, ptx) } };
}
