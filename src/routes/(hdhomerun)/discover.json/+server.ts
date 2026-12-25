/** Serves the HDHomeRun tuner discovery response. */

import { discoverTuner } from '#lib/server/livetv/hdhomerun.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request }) => discoverTuner(request);
