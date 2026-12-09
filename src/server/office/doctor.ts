import path from 'node:path';
import type { Floor } from '../floor.js';
import { DOCTOR_BY, Doctor } from '../machine-doctor.js';
import { APP_DIR } from '../upgrade.js';
import type { Ctx } from './context.js';

const same = (a: string, b: string) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

/** The floor the doctor's task goes to: the office's own checkout when it's a floor, else the first floor; none without floors. */
export function doctorFloor(ctx: Pick<Ctx, 'floors'>): Floor | undefined {
  const floors = [...ctx.floors.values()];
  return floors.find((f) => same(f.dir, APP_DIR)) ?? floors[0];
}

/** The machine doctor, wired to the office: its workers, its queue, its toasts and the monitor's pins. */
export function officeDoctor(ctx: Ctx): Doctor {
  return new Doctor({
    who: () => ({
      officePid: process.pid,
      workers: [...ctx.floors.values()].flatMap((f) => f.workers.owners().map((o) => ({ id: o.workerId, pid: o.pid, agent: o.agent }))),
    }),
    queue: (prompt, title, owner) => {
      const floor = doctorFloor(ctx);
      if (!floor) return 'there is no floor to queue it on';
      return floor.queue.add(prompt, DOCTOR_BY, title, undefined, undefined, undefined, undefined, owner);
    },
    openTask: () => {
      for (const f of ctx.floors.values()) {
        const t = f.queue.state().tasks.find((x) => x.addedBy === DOCTOR_BY && x.status !== 'done');
        if (!t) continue;
        if (t.status === 'running') return `a worker is on it on ${f.def.name}`;
        // The queue holds it, not fails it, while the budget is spent or the office is at its worker limit.
        const waits = ctx.ledger.hiringPaused ?? (ctx.machine.room() <= 0 ? 'the office is at its worker limit' : undefined);
        return `queued on ${f.def.name}${waits ? `, waiting: ${waits}` : ''}`;
      }
      return undefined;
    },
    worker: (id) => {
      const floor = ctx.workerFloor(id);
      const w = floor?.workers.get(id);
      if (!floor || !w) return undefined;
      const task = floor.queue.state().tasks.find((t) => t.workerId === id)?.title ?? w.task?.name;
      return { worker: w.name, floor: floor.def.name, ...(task ? { task: task.slice(0, 80) } : {}) };
    },
    // The services scan comes after the doctor is made: read it when asked.
    ports: () => new Map((ctx.services?.list() ?? []).map((s) => [s.pid, s.port])),
    toast: (text, level) => ctx.toastAll(text, level),
    pin: (label, advice, procs) => ctx.machine.pin(label, advice, procs),
    changed: () => ctx.machine.changed(),
  });
}
