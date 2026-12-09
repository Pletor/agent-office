import { appendFile, mkdirSync, readFileSync, writeFile } from 'node:fs';
import path from 'node:path';
import { MARK_SECTIONS, type MachineMark, type MarkSection } from '../shared/protocol.js';

// The monitor's marks, kept per section (CPU, GPU, memory, disk, the office's own) for the E window:
// up to 1000 each, in memory and in .agent-office/machine-marks/<section>.jsonl, so they're still
// there after a restart. Only the latest few go out with the machine's state; the window asks for
// the rest (http/routes/machine.ts).

export const KEEP = 1000;

/** The section a mark belongs in. */
export function sectionOf(m: Pick<MachineMark, 'kind'>): MarkSection {
  return m.kind === 'workers' ? 'cpu' : m.kind === 'doctor' ? 'office' : m.kind;
}

export class MarkHistory {
  private marks = new Map<MarkSection, MachineMark[]>();
  /** Lines in each file: past twice KEEP it's written again with the newest KEEP. */
  private lines = new Map<MarkSection, number>();
  private dir: string;

  constructor(dataDir: string, private keep = KEEP) {
    this.dir = path.join(dataDir, 'machine-marks');
    for (const s of MARK_SECTIONS) {
      const all = this.read(s);
      this.marks.set(s, all.slice(-keep));
      this.lines.set(s, all.length);
    }
  }

  add(m: MachineMark) {
    const s = sectionOf(m);
    const list = this.marks.get(s)!;
    list.push(m);
    if (list.length > this.keep) list.splice(0, list.length - this.keep);
    const n = (this.lines.get(s) ?? 0) + 1;
    this.lines.set(s, n);
    const file = this.file(s);
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch {
      return;
    }
    // Disk trouble mustn't take the office down: a mark that isn't written is only missing after a restart.
    if (n > 2 * this.keep) {
      this.lines.set(s, list.length);
      writeFile(file, list.map((x) => JSON.stringify(x)).join('\n') + '\n', { mode: 0o600 }, () => {});
    } else appendFile(file, `${JSON.stringify(m)}\n`, { mode: 0o600 }, () => {});
  }

  /** The newest first: `limit` marks from `offset`, and how many there are. */
  page(section: MarkSection, offset: number, limit: number): { total: number; marks: MachineMark[] } {
    const list = this.marks.get(section) ?? [];
    const end = Math.max(0, list.length - offset);
    return { total: list.length, marks: list.slice(Math.max(0, end - limit), end).reverse() };
  }

  private file(s: MarkSection) {
    return path.join(this.dir, `${s}.jsonl`);
  }

  private read(s: MarkSection): MachineMark[] {
    try {
      return readFileSync(this.file(s), 'utf8')
        .split('\n')
        .flatMap((l) => {
          try {
            const m = JSON.parse(l) as MachineMark;
            return m && typeof m.at === 'number' && typeof m.label === 'string' ? [m] : [];
          } catch {
            return [];
          }
        });
    } catch {
      return [];
    }
  }
}
