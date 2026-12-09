// The machine monitor's history for its E window: one section's marks, newest first, a page at a time
// (see server/machine-history.ts). The machine's state carries only the latest few.
import { MARK_SECTIONS, type MarkSection } from '../../../shared/protocol.js';
import { send } from '../util.js';
import type { Route } from '../router.js';

export const MACHINE_MARKS_PATH = '/api/machine/marks';

export const machineRoutes = {
  marks: {
    method: 'GET',
    path: MACHINE_MARKS_PATH,
    auth: 'session',
    handle: (ctx, { res, url }) => {
      const section = url.searchParams.get('section') as MarkSection;
      if (!MARK_SECTIONS.includes(section)) return send(res, 400, { error: `section is one of ${MARK_SECTIONS.join(', ')}` });
      const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0));
      const limit = Math.min(500, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 200)));
      send(res, 200, ctx.machine.marksLog.page(section, offset, limit));
    },
  },
} satisfies Record<string, Route>;
