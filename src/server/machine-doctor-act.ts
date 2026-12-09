import { execFile } from 'node:child_process';
import type { ProcRow } from './machine-telemetry.js';

// What the doctor does to the office's own processes: lower their priority first (they keep working,
// the rest of the machine comes first), and stop them only as the last step. Each process is touched
// only if its pid still has the name and start it had when it was judged (Win32_Process), so a pid
// that has been reused by another program is never hit.

export type ActResult = 'done' | 'gone' | 'mismatch' | 'failed';

/** `stop` ends the process; `lower` sets its priority to Below normal. Resolves to what became of each, in order. */
export function actVerified(rows: ProcRow[], action: 'stop' | 'lower'): Promise<ActResult[]> {
  if (process.platform !== 'win32' || !rows.length) return Promise.resolve(rows.map(() => 'failed' as const));
  const act = action === 'stop' ? 'Stop-Process -Id $id -Force -ErrorAction Stop' : "(Get-Process -Id $id -ErrorAction Stop).PriorityClass = 'BelowNormal'";
  // One call per process: an array of arrays with a single row would flatten in PowerShell.
  const calls = rows.map((r) => `Act ${r.pid} ${r.created} '${r.name.replace(/[^\w.\- ]/g, '')}'`).join('\n');
  const script = `function Act($id, $created, $name) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
  if (-not $p) { return 'gone' }
  if ([Math]::Abs($p.CreationDate.ToFileTimeUtc() - $created) -gt 10000000 -or -not ([IO.Path]::GetFileNameWithoutExtension($p.Name) -like "$name*")) { return 'mismatch' }
  try { ${act}; 'done' } catch { 'failed' }
}
${calls}`;
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 20_000 }, (_err, out) => {
      const said = String(out ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      resolve(rows.map((_, i) => (['done', 'gone', 'mismatch'].includes(said[i]) ? (said[i] as ActResult) : 'failed')));
    });
  });
}
