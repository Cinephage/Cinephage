/** Where a run keeps its files. Everything below RUN_DIR is deleted when a run starts. */

import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const PORT = 4319;

export const RUN_DIR = fileURLToPath(new URL('../../.playwright/run', import.meta.url));
export const DATA_DIR = join(RUN_DIR, 'data');
export const MOVIES_DIR = join(RUN_DIR, 'media', 'movies');
