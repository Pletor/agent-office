import { spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import readline from 'node:readline';
import type { MachineGpu } from '../shared/protocol.js';
import { parseNvidia, type LinuxRead, type WinFrame } from './machine-telemetry.js';

// The machine's hardware, read without starting a program on every reading: two long-lived samplers,
// nvidia-smi printing a line a card every 5 s, and on Windows one PowerShell loop printing a JSON line
// of raw performance counters (CIM classes, not Get-Counter's paths, which are translated on a Czech
// or German Windows). Each is started again, more slowly each time, if it ends, and both are stopped
// with the office; the PowerShell loop also ends by itself once the office's process is gone.

export const NVIDIA_ARGS = ['--query-gpu=index,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,power.limit,clocks.gr,fan.speed', '--format=csv,noheader,nounits', '-l', '5'];

/**
 * The Windows sampler. Memory, disks, network and video memory every 5 s; the GPU engines (hundreds of
 * instances) every 10 s, sent only where busy, as time busy since the last reading; the processes
 * (with their parent and start, for the doctor) every 30 s. Raw classes answer in tens of ms where the
 * formatted ones make WMI wait a quarter second each.
 */
export function winSamplerScript(officePid: number): string {
  return `
$ErrorActionPreference = 'SilentlyContinue'
$s = New-CimSession
$i = 0
$eng = @{}
$engT = 0
$cpu = @{}
function q($c, $p) { Get-CimInstance -CimSession $s -ClassName $c -Property ($p -split ',') }
function n($v) { if ($null -eq $v) { 0 } else { $v } }
function str($v) { '"' + ("$v" -replace '[\\\\"]', '') + '"' }
# The CPU package's energy meter (RAPL), where Windows has one: looked for once, so a machine without it sends nothing.
$rapl = [bool](q Win32_PerfRawData_PowerMeterCounter_EnergyMeter 'Name')
while ($true) {
  if (-not (Get-Process -Id ${officePid})) { exit }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $m = q Win32_PerfRawData_PerfOS_Memory 'PagesPersec,CommittedBytes,CommitLimit,AvailableBytes,Timestamp_Sys100NS'
  $o = @("""t"":$(n $m.Timestamp_Sys100NS)", """mem"":[$(n $m.CommittedBytes),$(n $m.CommitLimit),$(n $m.AvailableBytes),$(n $m.PagesPersec)]")
  $o += '"disk":[' + ((q Win32_PerfRawData_PerfDisk_PhysicalDisk 'Name,PercentIdleTime,CurrentDiskQueueLength,DiskReadBytesPersec,DiskWriteBytesPersec' | ? { $_.Name -ne '_Total' } | % { "[$(str $_.Name),$(n $_.PercentIdleTime),$(n $_.CurrentDiskQueueLength),$(n $_.DiskReadBytesPersec),$(n $_.DiskWriteBytesPersec)]" }) -join ',') + ']'
  $o += '"net":[' + ((q Win32_PerfRawData_Tcpip_NetworkInterface 'BytesReceivedPersec,BytesSentPersec,CurrentBandwidth' | % { "[$(n $_.BytesReceivedPersec),$(n $_.BytesSentPersec),$(n $_.CurrentBandwidth)]" }) -join ',') + ']'
  if ($rapl) {
    $e = q Win32_PerfRawData_PowerMeterCounter_EnergyMeter 'Name,Energy,Timestamp_Sys100NS' | ? { $_.Name -eq 'RAPL_Package0_PKG' }
    if ($e) { $o += """rapl"":[$($e.Energy),$($e.Timestamp_Sys100NS)]" }
  }
  $o += '"vram":[' + ((q Win32_PerfRawData_GPUPerformanceCounters_GPUAdapterMemory 'Name,DedicatedUsage,SharedUsage' | % { "[$(str $_.Name),$(n $_.DedicatedUsage),$(n $_.SharedUsage)]" }) -join ',') + ']'
  if ($i % 2 -eq 0) {
    $rows = @(q Win32_PerfRawData_GPUPerformanceCounters_GPUEngine 'Name,UtilizationPercentage,Timestamp_Sys100NS')
    if ($rows.Count) {
      $t = n $rows[0].Timestamp_Sys100NS
      $busy = @()
      $next = @{}
      foreach ($r in $rows) {
        $v = n $r.UtilizationPercentage
        $next[$r.Name] = $v
        $was = $eng[$r.Name]
        if ($engT -and $null -ne $was -and $v -gt $was) { $busy += "[$(str $r.Name),$($v - $was)]" }
      }
      if ($engT) { $o += """eng"":[$($t - $engT),[$($busy -join ',')]]" }
      $eng = $next
      $engT = $t
    }
    $o += '"gpm":[' + ((q Win32_PerfRawData_GPUPerformanceCounters_GPUProcessMemory 'Name,LocalUsage' | ? { $_.LocalUsage -gt 0 } | % { "[$(str $_.Name),$($_.LocalUsage)]" }) -join ',') + ']'
  }
  if ($i % 6 -eq 0) {
    $ps = @(q Win32_PerfRawData_PerfProc_Process 'Name,IDProcess,CreatingProcessID,PercentProcessorTime,ElapsedTime,WorkingSetPrivate,IODataBytesPersec' | ? { $_.IDProcess -gt 0 })
    $o += '"procs":[' + (($ps | % { "[$($_.IDProcess),$(n $_.CreatingProcessID),$(str $_.Name),$(n $_.PercentProcessorTime),$(n $_.ElapsedTime),$(n $_.WorkingSetPrivate),$(n $_.IODataBytesPersec)]" }) -join ',') + ']'
    # The command lines of the busiest few (CPU since the last look, and memory): the office reads the kind of work from them and never sends them on.
    $busy = @{}
    foreach ($r in $ps) { $k = "$($r.IDProcess)@$($r.ElapsedTime)"; $was = $cpu[$k]; if ($null -ne $was) { $busy[$r.IDProcess] = $r.PercentProcessorTime - $was } }
    $cpu = @{}
    foreach ($r in $ps) { $cpu["$($r.IDProcess)@$($r.ElapsedTime)"] = $r.PercentProcessorTime }
    $ids = @(($busy.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 10).Name) + @(($ps | Sort-Object WorkingSetPrivate -Descending | Select-Object -First 4).IDProcess) | Select-Object -Unique
    if ($ids.Count) {
      $cl = @(Get-CimInstance -CimSession $s Win32_Process -Filter (($ids | % { "ProcessId=$_" }) -join ' OR ') -Property ProcessId,CommandLine | ? { $_.CommandLine } | % { ,@($_.ProcessId, ("$($_.CommandLine)".Substring(0, [Math]::Min(400, "$($_.CommandLine)".Length)))) })
      $o += '"cmd":' + (ConvertTo-Json -InputObject $cl -Compress)
    }
  }
  $o += """ms"":$($sw.ElapsedMilliseconds)"
  [Console]::Out.WriteLine('{' + ($o -join ',') + '}')
  [Console]::Out.Flush()
  # The process list makes a few MB of strings a reading: let them go now, not when .NET gets round to it.
  [GC]::Collect()
  $i++
  Start-Sleep -Milliseconds ([Math]::Max(1000, 5000 - $sw.ElapsedMilliseconds))
}`;
}

type Spawn = typeof spawn;

/** A program that prints a line a reading and keeps running: started again, later each time, when it ends. */
export class LineChild {
  child?: ChildProcess;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private fails = 0;

  constructor(
    private cmd: string,
    private args: string[],
    private onLine: (line: string) => void,
    private spawnFn: Spawn = spawn,
  ) {}

  start() {
    if (this.stopped) return;
    const c = this.spawnFn(this.cmd, this.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.child = c;
    let missing = false;
    c.on('error', (err: NodeJS.ErrnoException) => {
      // Not installed (no NVIDIA card): nothing to start again.
      if (err.code === 'ENOENT') missing = true;
    });
    if (c.stdout) {
      readline.createInterface({ input: c.stdout }).on('line', (line) => {
        this.fails = 0;
        if (line.trim()) this.onLine(line);
      });
    }
    c.on('close', () => {
      if (this.child === c) this.child = undefined;
      if (this.stopped || missing) return;
      // 5 s, 10 s, 20 s … up to 5 min between tries while it keeps failing.
      const wait = Math.min(300_000, 5_000 * 2 ** this.fails++);
      this.timer = setTimeout(() => this.start(), wait);
      this.timer.unref();
    });
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.child?.kill();
    this.child = undefined;
  }
}

export interface SamplerSinks {
  nvidia(gpus: MachineGpu[]): void;
  win(frame: WinFrame): void;
  linux(read: LinuxRead): void;
}

/** The samplers for this machine: nvidia-smi anywhere it's installed, the PowerShell loop on Windows, /proc on Linux. */
export class Samplers {
  private children: LineChild[] = [];
  private timer?: NodeJS.Timeout;
  private gpus = new Map<number, MachineGpu>();

  constructor(
    private sinks: SamplerSinks,
    private platform: NodeJS.Platform = process.platform,
    private spawnFn: Spawn = spawn,
  ) {}

  start() {
    this.children.push(
      new LineChild('nvidia-smi', NVIDIA_ARGS, (line) => {
        const g = parseNvidia(line);
        if (!g) return;
        const { index, ...gpu } = g;
        this.gpus.set(index, gpu);
        this.sinks.nvidia([...this.gpus.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v));
      }, this.spawnFn),
    );
    if (this.platform === 'win32') {
      const script = Buffer.from(winSamplerScript(process.pid), 'utf16le').toString('base64');
      this.children.push(
        new LineChild('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', script], (line) => {
          try {
            this.sinks.win(JSON.parse(line) as WinFrame);
          } catch {
            // a line cut short
          }
        }, this.spawnFn),
      );
    }
    for (const c of this.children) c.start();
    if (this.platform === 'linux') {
      const read = async () => {
        const [meminfo, vmstat, diskstats, netdev] = await Promise.all(['/proc/meminfo', '/proc/vmstat', '/proc/diskstats', '/proc/net/dev'].map((f) => readFile(f, 'utf8').catch(() => '')));
        this.sinks.linux({ at: Date.now(), meminfo, vmstat, diskstats, netdev });
      };
      void read();
      this.timer = setInterval(() => void read(), 5_000);
      this.timer.unref();
    }
  }

  stop() {
    clearInterval(this.timer);
    for (const c of this.children) c.stop();
  }

  /** The samplers' own processes: the office's children the doctor never stops. */
  pids(): number[] {
    return this.children.flatMap((c) => (c.child?.pid ? [c.child.pid] : []));
  }
}
