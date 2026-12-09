import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { MachineProc, MachineSpec } from '../shared/protocol.js';

// What runs on the office's machine and what the machine is, for the monitor on the wall. Only
// programs' image names are read, never their command lines: the office's own has --password in it,
// and the monitor's state goes to everyone in the office.

const PS_OPTS = { windowsHide: true, timeout: 8000, maxBuffer: 4 * 2 ** 20 };

function powershell(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', command], PS_OPTS, (err, out) => (err ? reject(err) : resolve(String(out))));
  });
}

/** ConvertTo-Json gives one object, not a list, when there's one row. */
function rows(v: unknown): Record<string, unknown>[] {
  if (Array.isArray(v)) return v.filter((r) => r && typeof r === 'object');
  return v && typeof v === 'object' ? [v as Record<string, unknown>] : [];
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);

/**
 * Adds up the programs that run as several processes (chrome, Code, node) under one name. A process
 * with a story (a pid, from the Windows sampler) keeps the busiest one's, and how many there are.
 */
export function grouped(procs: MachineProc[]): MachineProc[] {
  const by = new Map<string, MachineProc>();
  const lead = new Map<string, number>();
  for (const p of procs) {
    const had = by.get(p.name);
    if (!had) {
      by.set(p.name, { ...p });
      lead.set(p.name, p.cpu);
      continue;
    }
    const { cpu, mem, io, gpu } = had;
    if (p.pid !== undefined && p.cpu > lead.get(p.name)!) {
      Object.assign(had, p);
      lead.set(p.name, p.cpu);
    }
    had.cpu = cpu + p.cpu;
    had.mem = mem + p.mem;
    if (p.io || io) had.io = (io ?? 0) + (p.io ?? 0);
    if (p.gpu || gpu) had.gpu = Math.min(100, (gpu ?? 0) + (p.gpu ?? 0));
    if (had.pid !== undefined) had.count = (had.count ?? 1) + 1;
  }
  return [...by.values()].map((p) => ({ ...p, cpu: Math.round(p.cpu * 10) / 10 }));
}

/**
 * Win32_PerfFormattedData_PerfProc_Process as JSON: one instance per process ("chrome", "chrome#3"),
 * its CPU a percent of one core, and the _Total and Idle instances, which aren't programs.
 */
export function parseWinProcs(json: string, cores: number): MachineProc[] {
  const out: MachineProc[] = [];
  for (const r of rows(JSON.parse(json || 'null'))) {
    const name = String(r.Name ?? '').replace(/#\d+$/, '');
    if (!name || name === '_Total' || name === 'Idle') continue;
    out.push({ name, cpu: num(r.PercentProcessorTime) / Math.max(1, cores), mem: num(r.WorkingSetPrivate) });
  }
  return grouped(out);
}

/** `ps -Ao pcpu=,rss=,comm=`: CPU as a percent of one core, memory in KB, then the program (a path on macOS, maybe with spaces). */
export function parsePs(text: string, cores: number): MachineProc[] {
  const out: MachineProc[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*([\d.]+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    out.push({ name: path.posix.basename(m[3]), cpu: Number(m[1]) / Math.max(1, cores), mem: Number(m[2]) * 1024 });
  }
  return grouped(out);
}

/** The busiest `n`, by CPU, memory, GPU or I/O (a program without GPU or I/O readings counts as 0 there). */
export function topProcs(procs: MachineProc[], by: 'cpu' | 'mem' | 'gpu' | 'io', n = 5): MachineProc[] {
  return [...procs].sort((a, b) => (b[by] ?? 0) - (a[by] ?? 0)).slice(0, n);
}

/** Every program running now, by name. Costs a second or two of CPU on Windows, so it's asked for sparingly (see MachineMarks). */
export async function probeProcs(): Promise<MachineProc[]> {
  const cores = os.cpus().length;
  if (process.platform === 'win32') {
    return parseWinProcs(await powershell('Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Select-Object Name,PercentProcessorTime,WorkingSetPrivate | ConvertTo-Json -Compress'), cores);
  }
  const out = await new Promise<string>((resolve, reject) => {
    execFile('ps', ['-Ao', 'pcpu=,rss=,comm='], PS_OPTS, (err, text) => (err ? reject(err) : resolve(String(text))));
  });
  return parsePs(out, cores);
}

/** `{ gpus, disks }` from Win32_VideoController and Win32_LogicalDisk, as JSON. */
export function parseWinSpec(json: string): Pick<MachineSpec, 'gpus' | 'disks'> {
  const v = (JSON.parse(json || 'null') ?? {}) as { gpus?: unknown; disks?: unknown };
  return {
    // AdapterRAM is 32-bit: a card with 4 GB or more says 4095 MB (0xFFF00000), which isn't its size, so that's left out.
    gpus: rows(v.gpus)
      .filter((g) => g.Name)
      .map((g) => ({ name: String(g.Name), ...(num(g.AdapterRAM) > 0 && num(g.AdapterRAM) < 0xfff00000 ? { mem: num(g.AdapterRAM) } : {}) })),
    disks: rows(v.disks)
      .filter((d) => d.DeviceID)
      .map((d) => ({ id: String(d.DeviceID), size: num(d.Size), free: num(d.FreeSpace) })),
  };
}

/** What the machine is. The graphics and disks only on Windows; elsewhere what Node knows. No host or user names. */
export async function probeSpec(): Promise<MachineSpec> {
  const cpus = os.cpus();
  const spec: MachineSpec = {
    cpu: (cpus[0]?.model ?? 'Unknown CPU').replace(/\s+/g, ' ').trim(),
    threads: cpus.length,
    mem: os.totalmem(),
    os: `${os.version()} (${os.release()})`,
  };
  if (process.platform !== 'win32') return spec;
  try {
    const json = await powershell(
      "@{ gpus = @(Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM); disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID,Size,FreeSpace) } | ConvertTo-Json -Compress -Depth 3",
    );
    return { ...spec, ...parseWinSpec(json) };
  } catch {
    return spec;
  }
}
