/** Serves the HDHomeRun channel lineup and playback URLs to authenticated clients. */

import { getTunerLineup } from '#lib/server/livetv/hdhomerun.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request, locals }) => getTunerLineup(request, locals.apiKey);
