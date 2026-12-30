/** GET/POST /api/playbacks - list visible playback contexts and create one. */

import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { playbackFileExists } from '#lib/server/playback/progress.js';
import {
	getPlaybackContextService,
	playbackErrorResponse,
	MAX_SECONDS
} from '#lib/server/playback/context/index.js';
import { getOwnedDevice, requireDevice } from '#lib/server/devices/service.js';
import { hub } from '#lib/server/realtime/hub.js';

const mediaSchema = z.object({
	kind: z.enum(['movie', 'episode']),
	fileId: z.string().min(1),
	title: z.string().optional(),
	subtitle: z.string().optional(),
	durationSec: z.number().min(0).max(MAX_SECONDS).optional()
});

const createSchema = z.object({
	media: mediaSchema,
	queue: z.array(mediaSchema).min(1).optional(),
	index: z.number().int().min(0).optional(),
	startAtSec: z.number().optional(),
	autoplay: z.boolean().optional(),
	rendererDeviceId: z.string().min(1).optional()
});

function memberName(user: NonNullable<App.Locals['user']>): string {
	return user.displayUsername || user.name || user.username || user.email;
}

export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const userId = event.locals.user!.id;
	return Response.json({ playbacks: getPlaybackContextService().listPlaybacks(userId) });
};

export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const resolved = await requireDevice(event);
	if ('response' in resolved) return resolved.response;

	let rawBody: unknown;
	try {
		rawBody = await event.request.json();
	} catch {
		return Response.json({ error: 'Invalid JSON body', code: 'VALIDATION_ERROR' }, { status: 400 });
	}
	const parsed = createSchema.safeParse(rawBody);
	if (!parsed.success) {
		return Response.json(
			{
				error: 'Invalid playback request',
				code: 'VALIDATION_ERROR',
				details: parsed.error.issues.map((issue) => ({
					path: issue.path.join('.'),
					message: issue.message
				}))
			},
			{ status: 400 }
		);
	}
	const body = parsed.data;
	const userId = event.locals.user!.id;

	if (!(await playbackFileExists(body.media.kind, body.media.fileId))) {
		return Response.json({ error: 'File not found', code: 'FILE_NOT_FOUND' }, { status: 404 });
	}

	let targetDevice = { id: resolved.device.id, name: resolved.device.name };
	if (body.rendererDeviceId && body.rendererDeviceId !== resolved.device.id) {
		const target = await getOwnedDevice(userId, body.rendererDeviceId);
		if (!target) {
			return Response.json(
				{ error: 'Device not found', code: 'DEVICE_NOT_FOUND' },
				{ status: 404 }
			);
		}
		if (!hub.isOnline(target.id)) {
			return Response.json({ error: 'Device is offline', code: 'DEVICE_OFFLINE' }, { status: 409 });
		}
		targetDevice = { id: target.id, name: target.name };
	}

	try {
		const playback = getPlaybackContextService().createPlayback({
			userId,
			userName: memberName(event.locals.user!),
			deviceId: resolved.device.id,
			deviceName: resolved.device.name,
			targetDeviceId: targetDevice.id,
			targetDeviceName: targetDevice.name,
			media: body.media,
			queue: body.queue,
			index: body.index,
			startAtSec: body.startAtSec,
			autoplay: body.autoplay
		});
		return Response.json({ playback }, { status: 201 });
	} catch (error) {
		return playbackErrorResponse(error);
	}
};
