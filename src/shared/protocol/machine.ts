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

/** A program using a GPU: by image name only, like MachineProc. */
export interface MachineGpuProc {
  name: string;
  /** Percent of its busiest engine, 0-100. */
  util: number;
  /** Dedicated video memory it holds, bytes. */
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
}

/** Something the doctor did: stopped one of the office's own processes, or handed a problem to a worker. */
export interface DoctorAction {
  at: number;
  kind: 'stopped' | 'escalated' | 'failed';
  text: string;
}

export interface DoctorState {
  /** Whether it stops the office's own runaway and orphaned processes by itself (AGENT_OFFICE_DOCTOR). */
  auto: boolean;
  /** Whether it queues a worker for a problem it can't fix (AGENT_OFFICE_DOCTOR_ESCALATE). */
  escalate: boolean;
  findings: DoctorFinding[];
  /** The latest first-to-last, a few dozen at most. */
  actions: DoctorAction[];
  /** The doctor's task on the queue while there is one: its status, and why it waits if it does. */
  task?: string;
}
