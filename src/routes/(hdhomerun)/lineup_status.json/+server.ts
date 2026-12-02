/** Serves the HDHomeRun tuner lineup scan status. */

import { getTunerLineupStatus } from '#lib/server/livetv/hdhomerun.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = () => getTunerLineupStatus();
