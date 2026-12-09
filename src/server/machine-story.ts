import type { MachineProc } from '../shared/protocol.js';
import { procKey, type Owned } from './machine-doctor-procs.js';
import type { ProcRow } from './machine-telemetry.js';

// Where each busy process comes from, what it's doing and what to change so it doesn't happen again:
// the monitor's marks and the doctor's findings and task are told from this. Its command line is
// read on the server only, to name the kind of work ("npm test", "vite build"); it's never sent on.

/** A Windows FILETIME (100 ns since 1601) as ms since 1970. */
export const filetimeMs = (ft: number) => ft / 1e4 - 11_644_473_600_000;

const base = (s: string) => s.replace(/^["']|["']$/g, '').split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat|ps1|js|mjs|cjs)$/i, '').toLowerCase();

/**
 * The kind of work a command line is, in a few words: the program and its subcommand, never a path,
 * a flag's value or anything past the subcommand. Undefined when it says nothing more than the name.
 */
export function workOf(cmd: string | undefined, name: string): string | undefined {
  if (!cmd) return undefined;
  const words = (cmd.match(/"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^"|"$/g, ''));
  const exe = base(words[0] ?? name);
  const plain = words.slice(1).filter((w) => !w.startsWith('-'));
  // Only a file's name or a plain word is shown, never inline code (node -e "…"), a path or a value.
  const scriptOf = (i: number) => (plain[i] && /^[\w.\-\\/:]+\.\w{1,4}$/.test(plain[i]) ? base(plain[i]) : undefined);
  const word = (w: string | undefined) => (w && /^[a-z][\w:-]{0,30}$/i.test(w) ? w : '');
  const has = (re: RegExp) => words.some((w) => re.test(w));
  const npmAt = words.findIndex((w) => /^(npm|pnpm|yarn)$/.test(base(w)) || /npm-cli\.js$/i.test(w));
  if (npmAt >= 0) {
    const [sub, script] = words.slice(npmAt + 1).filter((w) => !w.startsWith('-')).map(word);
    if (!sub) return 'npm';
    return sub === 'run' || sub === 'run-script' ? `npm run ${script}`.trim() : `npm ${sub}`;
  }
  if (exe === 'npx') return `npx ${word(plain[0])}`.trim();
  if (exe === 'git') return `git ${word(plain.find((w) => word(w)))}`.trim();
  if (exe === 'node' || exe === 'tsx' || exe === 'bun' || exe === 'deno') {
    if (has(/--test\b/)) return 'node --test';
    if (has(/^(-e|--eval|-p|--print)$/)) return `${exe} -e (inline code)`;
    const tool = words.slice(1).map((w) => base(w)).find((w) => /^(vitest|jest|mocha|tsc|tsgo|vite|next|webpack|esbuild|rollup|eslint|prettier|playwright|claude|agent-office|tsx)$/.test(w));
    if (tool === 'vite' || tool === 'next') return `${tool} ${plain.find((w) => /^(build|dev|preview|start|serve)$/.test(w)) ?? 'dev'}`;
    if (tool) return tool;
    const script = scriptOf(0);
    return script ? `node ${script}` : 'node';
  }
  if (/^(python|python3|py)$/.test(exe)) return has(/^-m$/) ? `python -m ${word(plain[0])}`.trim() : `python ${scriptOf(0) ?? ''}`.trim();
  if (/^(powershell|pwsh)$/.test(exe)) return has(/-EncodedCommand$/i) ? 'powershell (script)' : `powershell ${scriptOf(0) ?? ''}`.trim();
  if (/^(cargo|go|dotnet|gradle|mvn|make)$/.test(exe)) return `${exe} ${word(plain[0])}`.trim();
  return undefined;
}

const TESTS = /test|vitest|jest|mocha/;
const BUILDS = /build|tsc|tsgo|webpack|esbuild|rollup|cargo|gradle|mvn|make/;
const BROWSERS = /^(chrome|msedge|firefox|brave|opera|code|cursor|discord|slack|teams|ms-teams|spotify)$/i;

export interface AdviceCtx {
  threads: number;
  workers: number;
}

/** What to change so this process doesn't load the machine again, if there's something concrete to say. */
export function adviceFor(p: MachineProc, ctx: AdviceCtx): string | undefined {
  const min = Math.round((p.age ?? 0) / 60_000);
  const who = p.office?.worker ? `${p.office.worker}’s ` : '';
  const name = p.name.toLowerCase();
  if (name === 'msmpeng' || name === 'mssense') return 'Microsoft Defender is scanning what the workers write: add exclusions for node_modules, dist and .agent-office\\worktrees (Windows Security → Virus & threat protection → Exclusions).';
  if (/^vmmem/.test(name)) return 'WSL or a virtual machine holds this: cap it in %UserProfile%\\.wslconfig (processors=, memory=) or shut it down with wsl --shutdown.';
  if (/^(searchindexer|searchprotocolhost)$/.test(name)) return 'Windows Search is indexing the projects: exclude the projects folder from indexing (Indexing Options → Modify).';
  if (p.work && TESTS.test(p.work) && min >= 5) return `${who}test run (${p.work}) has gone ${min} min: give the suite a timeout (node --test --test-timeout=60000, vitest testTimeout) and find the test that hangs.`;
  if (p.work && BUILDS.test(p.work) && min >= 5) return `${who}${p.work} has run ${min} min: check it isn't left in watch mode, and build less at once.`;
  if (p.work?.startsWith('dev server') || p.work === 'vite dev' || p.work === 'next dev') return `${who}dev server is working hard: stop it when it isn’t being looked at, or turn off its file watching of node_modules.`;
  if (BROWSERS.test(name) && (p.gpu ?? 0) < 2 && p.cpu >= 10) return `${p.name} draws on the CPU: turn on hardware acceleration (its Settings → System → "Use graphics acceleration when available") so the GPU does it.`;
  if (p.office && ctx.workers > Math.max(1, Math.floor(ctx.threads / 4))) return `${ctx.workers} workers on ${ctx.threads} threads is a lot when they build and test at once: lower the worker limit to ${Math.max(1, Math.floor(ctx.threads / 4))} (⚙️ Settings → Worker limit).`;
  return undefined;
}

export interface StoryCtx extends AdviceCtx {
  cores: number;
  now: number;
  /** Command lines by pid: read on the server, never sent. */
  cmds: Map<number, string>;
  /** The office's processes (the doctor's last look), by procKey. */
  owned?: Map<string, Owned>;
  /** The web servers workers started: port by pid. */
  ports?: Map<number, number>;
  /** A worker's name, floor and task by its id. */
  worker?: (id: string) => { worker?: string; floor?: string; task?: string } | undefined;
  /** The most of a core each process kept busy, by procKey. */
  peaks?: Map<string, number>;
  /** GPU engine use by pid, percent. */
  gpu?: Map<number, number>;
}

/** Every process with its story, CPU as a percent of the machine (as MachineProc has it). */
export function tell(rows: ProcRow[], ctx: StoryCtx): MachineProc[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  return rows
    .filter((r) => r.name !== 'Idle' && r.name !== '_Total')
    .map((r) => {
      const chain: string[] = [];
      for (let p = byPid.get(r.ppid), c = r; p && p.created <= c.created && chain.length < 4; c = p, p = byPid.get(p.ppid)) chain.push(p.name);
      const own = ctx.owned?.get(procKey(r));
      const port = ctx.ports?.get(r.pid);
      const work = port ? `dev server on port ${port}` : workOf(ctx.cmds.get(r.pid), r.name);
      const p: MachineProc = {
        name: r.name,
        cpu: r.core / Math.max(1, ctx.cores),
        mem: r.mem,
        pid: r.pid,
        ...(chain.length ? { chain } : {}),
        ...(own ? { office: own.worker ? ctx.worker?.(own.worker) ?? { worker: own.worker } : {} } : {}),
        ...(work ? { work } : {}),
        age: Math.max(0, ctx.now - filetimeMs(r.created)),
        peak: Math.max(r.core, ctx.peaks?.get(procKey(r)) ?? 0),
        ...(r.io ? { io: r.io } : {}),
        ...(ctx.gpu?.get(r.pid) ? { gpu: ctx.gpu.get(r.pid) } : {}),
      };
      const advice = adviceFor(p, ctx);
      return advice ? { ...p, advice } : p;
    });
}

const mins = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : ms < 2 * 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`);

/** One process's story in a line: "node (pid 123) · npm test · Ann's worker on agent-office, task "Fix login" · under bash ← node · 12 min · peak 100%". */
export function storyLine(p: MachineProc): string {
  // Without a pid (not Windows) nothing is known of where it came from.
  const where = p.office ? (p.office.worker ? `${p.office.worker}${p.office.floor ? ` on ${p.office.floor}` : ''}${p.office.task ? `, task "${p.office.task}"` : ''}` : 'the office itself') : p.pid !== undefined ? 'not the office’s' : undefined;
  return [
    `${p.name}${p.pid !== undefined ? ` (pid ${p.pid}${p.count && p.count > 1 ? `, ${p.count} processes` : ''})` : ''}`,
    p.work,
    where,
    p.chain?.length ? `under ${p.chain.join(' ← ')}` : undefined,
    p.age !== undefined ? `running ${mins(p.age)}` : undefined,
    p.peak !== undefined ? `peak ${p.peak}% of a core` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}
