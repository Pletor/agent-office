/**
 * The machine monitor on the west wall: E opens what the machine is and every pin on its graphs, with
 * what was running on the machine at each. Its picture is drawn with the other boards (boards/machine.ts).
 */
import type { Ctx } from '../../core/context';
import { boardHint, onE } from '../../core/hint';
import { openMachine } from './ui';

// The kinds of thing you can use that this defines (see InteractKinds in world/types.ts).
declare module '../../world/types' {
  interface InteractKinds {
    machine: true;
  }
}

export function installMachine(ctx: Ctx) {
  ctx.interactions.define('machine', {
    reach: 9,
    hint: () => boardHint('🖥️ Machine monitor'),
    use: onE(() => openMachine(ctx.net)),
  });
}
