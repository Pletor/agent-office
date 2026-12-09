import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adviceFor, storyLine, tell, workOf } from '../src/server/machine-story.js';
import { officeProcs } from '../src/server/machine-doctor-procs.js';
import type { ProcRow } from '../src/server/machine-telemetry.js';

test('the kind of work from a command line: program and subcommand, never paths, flags\u2019 values or inline code', () => {
  const cases: [string, string | undefined][] = [
    ['"C:\\Program Files\\nodejs\\node.exe" "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js" test', 'npm test'],
    ['npm.cmd run build --silent', 'npm run build'],
    ['node C:\\x\\node_modules\\vitest\\vitest.mjs run', 'vitest'],
    ['node /home/ann/app/node_modules/.bin/vite build', 'vite build'],
    ['node --import tsx --test tests/a.test.ts', 'node --test'],
    ['node -e "for(;;){}"', 'node -e (inline code)'],
    ['node bin/agent-office.js --password hunter2 --port 4620', 'agent-office'],
    ['node C:\\Users\\ann\\secret-project\\server.js --token=abc', 'node server'],
    ['"C:\\Program Files\\Git\\cmd\\git.exe" fetch origin --prune', 'git fetch'],
    ['powershell -NoProfile -EncodedCommand AAAA', 'powershell (script)'],
    ['C:\\Windows\\System32\\svchost.exe -k netsvcs', undefined],
  ];
  for (const [cmd, want] of cases) assert.equal(workOf(cmd, 'x'), want, cmd);
  for (const [cmd] of cases) assert.doesNotMatch(workOf(cmd, 'x') ?? '', /hunter2|abc|Users|for\(/);
});

test('advice: Defender, a hanging test run, CPU-drawn browsers, too many workers', () => {
  const ctx = { threads: 16, workers: 2 };
  assert.match(adviceFor({ name: 'MsMpEng', cpu: 6, mem: 1 }, ctx)!, /exclusions for node_modules/);
  assert.match(adviceFor({ name: 'node', cpu: 6, mem: 1, work: 'npm test', age: 15 * 60_000, office: { worker: 'Ann' } }, ctx)!, /Ann’s test run \(npm test\) has gone 15 min: give the suite a timeout/);
  assert.match(adviceFor({ name: 'chrome', cpu: 20, mem: 1, gpu: 0 }, ctx)!, /hardware acceleration/);
  assert.equal(adviceFor({ name: 'chrome', cpu: 20, mem: 1, gpu: 30 }, ctx), undefined);
  assert.match(adviceFor({ name: 'node', cpu: 20, mem: 1, office: {} }, { threads: 16, workers: 6 })!, /lower the worker limit to 4/);
});

const p = (pid: number, ppid: number, created: number, core = 0, name = 'node'): ProcRow => ({ pid, ppid, name, created, core, mem: 100 });

test('a process\u2019s story: parents, the office\u2019s worker, floor and task, work, age and peak', () => {
  const FT = (ms: number) => (ms + 11_644_473_600_000) * 1e4;
  const now = 1_800_000_000_000;
  const rows = [p(1000, 4, FT(now - 3_600_000)), p(1100, 1000, FT(now - 1_200_000), 0, 'bash'), p(1101, 1100, FT(now - 600_000), 99), p(2000, 4, FT(now - 60_000), 50, 'chrome')];
  const owned = officeProcs(rows, { officePid: 1000, workers: [{ id: 'w1', pid: 1100, agent: false }] }, new Map());
  const [, , burner, chrome] = tell(rows, {
    cores: 16, now, threads: 16, workers: 1, owned,
    cmds: new Map([[1101, 'node C:\\a\\node_modules\\npm\\bin\\npm-cli.js test']]),
    worker: (id) => (id === 'w1' ? { worker: 'Ann', floor: 'agent-office', task: 'Fix login' } : undefined),
    peaks: new Map(), gpu: new Map(),
  });
  assert.equal(burner.work, 'npm test');
  assert.deepEqual(burner.chain, ['bash', 'node']);
  assert.deepEqual(burner.office, { worker: 'Ann', floor: 'agent-office', task: 'Fix login' });
  assert.equal(Math.round(burner.age! / 60_000), 10);
  assert.match(burner.advice!, /Ann’s test run \(npm test\) has gone 10 min/);
  assert.equal(storyLine(burner), 'node (pid 1101) · npm test · Ann on agent-office, task "Fix login" · under bash ← node · running 10 min · peak 99% of a core');
  assert.equal(chrome.office, undefined);
  assert.match(storyLine(chrome), /not the office’s/);
});
