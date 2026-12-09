import type { DoctorFinding, MachineProc, MachineState } from '../shared/protocol.js';
import { fmtBytes, fmtGb } from '../shared/machine.js';
import type { DoctorSample } from './machine-doctor-rules.js';
import { storyLine } from './machine-story.js';

// The task the doctor hands a worker: the machine in numbers, the busiest programs with where they
// come from, what they're doing and what to change (no command lines or paths), what the doctor found
// and did, and which of the office's processes the worker may stop.

export const ago = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

export interface PromptCtx {
  now: number;
  last?: DoctorSample;
  findings: DoctorFinding[];
  /** The office's processes the worker may stop, with their stories. */
  stoppable: MachineProc[];
  actions: string[];
}

const told = (p: MachineProc) => `- ${storyLine(p)} · ${Math.round(p.cpu)}% of the machine · ${fmtBytes(p.mem)}${p.advice ? `\n  → ${p.advice}` : ''}`;

export function doctorPrompt(m: MachineState, c: PromptCtx): string {
  const procs = c.last?.procs ?? [];
  const mem = m.memTotal ? Math.round((m.memUsed / m.memTotal) * 100) : 0;
  const top = (by: 'cpu' | 'mem') => [...procs].sort((a, b) => b[by] - a[by]).slice(0, 6);
  const lines = [
    'You are the machine doctor of this agent office. The computer the office runs on is slow, stutters or is overloaded. Find out why and say what to do. The CPU must stay free: apps must not stutter or crash.',
    '',
    `## The machine now (${new Date(c.now).toISOString()})`,
    `- ${m.spec ? `${m.spec.cpu}, ${m.spec.threads} threads, ${fmtGb(m.spec.mem)} RAM, ${m.spec.os}` : `${m.cores} threads`}`,
    `- CPU ${m.cpu}% · memory ${mem}% (${fmtGb(m.memUsed)} of ${fmtGb(m.memTotal)})${m.memory ? ` · commit ${m.memory.commitPct}% · ${m.memory.pagesPerSec} hard page faults/s` : ''}`,
    ...(m.gpus ?? []).map((g) => `- GPU ${g.name}: ${g.util}% busy${g.memTotal ? `, video memory ${fmtGb(g.memUsed)} of ${fmtGb(g.memTotal)}` : ''}${g.temp !== undefined ? `, ${g.temp} °C` : ''}${g.power !== undefined ? `, ${g.power} W` : ''}`),
    ...(m.disk ?? []).map((d) => `- Disk ${d.name}: ${d.busy}% busy, ${d.queue} waiting, read ${fmtBytes(d.readBps)}/s, write ${fmtBytes(d.writeBps)}/s`),
    ...(c.last?.space ?? []).map((d) => `- Drive ${d.id}: ${fmtGb(d.free)} free of ${fmtGb(d.size)}`),
    ...(m.net ? [`- Network: ${fmtBytes(m.net.rxBps)}/s in, ${fmtBytes(m.net.txBps)}/s out`] : []),
    `- Workers in the office: ${m.workers}${m.limit !== undefined ? ` (limit ${m.limit})` : ''}`,
    ...(m.gpuProcs?.length ? [`- Programs on the GPU: ${m.gpuProcs.map((p) => `${p.name} ${p.util}% ${fmtBytes(p.mem)}`).join(', ')}`] : []),
    '',
    '## Busiest programs by CPU',
    ...(top('cpu').map(told).join('\n') || '- unknown').split('\n'),
    '',
    '## Biggest programs by memory',
    ...(top('mem').map(told).join('\n') || '- unknown').split('\n'),
    '',
    '## What the doctor found',
    ...(c.findings.map((f) => `- ${f.kind} (${f.severity}, for ${ago(c.now - f.since)}): ${f.evidence}\n  → ${f.advice}`).join('\n') || '- Nothing past its threshold right now: someone asked for a check-up.').split('\n'),
    ...(c.actions.length ? ['', '## What the doctor already did', ...c.actions.map((a) => `- ${a}`)] : []),
    '',
    '## The office’s own processes you may stop',
    ...(c.stoppable.map((p) => `- ${storyLine(p)}`).join('\n') || '- None right now.').split('\n'),
    '',
    '## Rules',
    '- Diagnose with read-only commands (Get-Process, Get-CimInstance, nvidia-smi, top, ps). Print no command lines of other programs: they can hold passwords.',
    '- You may lower the priority of, or stop, ONLY the office’s processes listed above, by pid, after checking that pid still has that name. Never stop, uninstall or change anything else: for every other program, say what the person should do.',
    '- Change no system settings and open no pull request unless the cause is in this repository.',
    '- End with a short report: what is wrong, the evidence, what you did (if anything), and what to change so it doesn’t happen again, most important first.',
  ];
  return lines.join('\n');
}
