// The machine's hardware as the samplers read it (server/machine-telemetry.ts), and the machine doctor
// (server/machine-doctor.ts). Part of MachineState (settings.ts).

/** A graphics card: NVIDIA's from nvidia-smi; others from Windows' GPU counters (no temperature or power there). */
export interface MachineGpu {
  name: string;
  /** Percent busy, 0-100 (the busiest engine for a card without nvidia-smi). */
  util: number;
  /** Video memory in use and in all, bytes; memTotal is missing when the system doesn't say (an integrated GPU sharing RAM). */
  memUsed: number;
  memTotal?: number;
  /** °C. */
  temp?: number;
  /** Watts. */
  power?: number;
  powerLimit?: number;
  /** Fan, percent. */
  fan?: number;
}

/** A physical disk: how busy it is and how fast it reads and writes. */
export interface MachineDisk {
  /** Its number and drives, e.g. "1 C: P:". */
  name: string;
  /** Percent of the time it was busy, 0-100. */
  busy: number;
  /** Requests waiting for it now. */
  queue: number;
  readBps: number;
  writeBps: number;
}

/**
 * Where a process comes from and what it's doing, for the monitor's marks and the doctor: never its
 * command line (it can hold passwords), only what kind of work that is.
 */
export interface ProcStory {
  pid?: number;
  /** How many processes have this name (chrome, node). */
  count?: number;
  /** Its parents' names, nearest first. */
  chain?: string[];
  /** Whether it runs under the office, and then which worker, floor and task started it. */
  office?: { worker?: string; floor?: string; task?: string };
  /** The kind of work, from its command line: "npm test", "vite build", "git fetch", "dev server on port 5173". */
  work?: string;
  /** How long it has been running, ms. */
  age?: number;
  /** The most of one core it has kept busy at a reading, percent. */
  peak?: number;
  /** Bytes a second it reads and writes (all I/O, disk and network). */
  io?: number;
  /** Percent of its busiest GPU engine. */
  gpu?: number;
  /** What to change so it doesn't happen again. */
  advice?: string;
}

/** The sections of the monitor's history: each keeps up to 1000 marks, kept across restarts (server/machine-history.ts). */
export const MARK_SECTIONS = ['cpu', 'gpu', 'mem', 'disk', 'office'] as const;
export type MarkSection = (typeof MARK_SECTIONS)[number];

/** A program using a GPU: by image name only, like MachineProc. */
export interface MachineGpuProc {
  name: string;
  /** Percent of its busiest engine, 0-100. */
  util: number;
  /** Video memory it has now, bytes. */
  mem: number;
}

export type DoctorKind = 'cpu' | 'memory' | 'paging' | 'vram' | 'gpu' | 'disk-busy' | 'disk-space' | 'runaway' | 'orphan';

/** Something the doctor found wrong with the machine, while it lasts. */
export interface DoctorFinding {
  kind: DoctorKind;
  /** Which one, when there can be several (a disk's drive, a runaway's pid). */
  key: string;
  severity: 'warn' | 'critical';
  /** When the condition began. */
  since: number;
  /** What it saw, in numbers and program names, e.g. "CPU 97% for 2 min · busiest: node 40%, chrome 12%". */
  evidence: string;
  /** What to do about it. */
  advice: string;
  /** The programs behind it, with where they come from and what they're doing. */
  procs?: ProcStoryProc[];
}

/** A program in a finding: MachineProc's fields (settings.ts), repeated here so this file needs no import from there. */
export interface ProcStoryProc extends ProcStory {
  name: string;
  cpu: number;
  mem: number;
}

/** Something the doctor did: stopped one of the office's own processes, or handed a problem to a worker. */
export interface DoctorAction {
  at: number;
  kind: 'stopped' | 'lowered' | 'escalated' | 'failed';
  text: string;
}

export interface DoctorState {
  /** Whether it stops the office's own runaway and orphaned processes by itself (AGENT_OFFICE_DOCTOR). */
  auto: boolean;
  /** Whether it queues a worker by itself for a problem it can't fix (AGENT_OFFICE_DOCTOR_ESCALATE=on); "Ask the doctor" always can. */
  escalate: boolean;
  findings: DoctorFinding[];
  /** The latest first-to-last, a few dozen at most. */
  actions: DoctorAction[];
  /** The doctor's task on the queue while there is one: its status, and why it waits if it does. */
  task?: string;
}

/** What the machine draws from the wall and what it costs (server/machine-power.ts): sent only while the CPU or a card is measured. */
export interface MachinePower {
  /** The CPU package, W, measured (RAPL on Windows); missing where it can't be read. */
  cpu?: number;
  /** The cards nvidia-smi gives power for, W measured, with their power limit. */
  gpus: { name: string; power: number; limit?: number }[];
  /** The rest of the machine, W: an estimate (AGENT_OFFICE_POWER_REST_W). */
  rest: number;
  /** The power supply's efficiency, 0-1 (AGENT_OFFICE_POWER_PSU_EFF). */
  eff: number;
  /** From the wall now, W: (measured + rest) / eff. */
  wall: number;
  /** The tile's top, W: the CPU's peak, the cards' limits and the rest, from the wall. */
  max: number;
  /** The last few minutes of `wall`, oldest first. */
  history: number[];
  /** Per kWh (AGENT_OFFICE_POWER_PRICE, AGENT_OFFICE_POWER_CURRENCY). */
  price: number;
  currency: string;
  /** Since `since` (local midnight, or when the office started if later), counted in memory. */
  todayKwh: number;
  todayCost: number;
  since: number;
  /** The average wall W since `avgSince` (the last hour at most), and what a day and 30 days cost at it. */
  avgW: number;
  avgSince: number;
  perDay: number;
  perMonth: number;
}
