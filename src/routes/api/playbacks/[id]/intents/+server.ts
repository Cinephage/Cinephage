/** POST /api/playbacks/{id}/intents - membership, transport, queue and renderer intents. */

import type { RequestHandler } from './$types.js';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema.js';
import { getOwnedDevice, requireDevice } from '#lib/server/devices/service.js';
import { hub } from '#lib/server/realtime/hub.js';
import {
	getPlaybackContextService,
	playbackErrorResponse,
	MAX_SECONDS,
	type IntentContext,
	type PlaybackIntent
} from '#lib/server/playback/context/index.js';

const queueEntrySchema = z.object({
	kind: z.enum(['movie', 'episode']),
	fileId: z.string().min(1),
	title: z.string().optional(),
	subtitle: z.string().optional(),
	durationSec: z.number().min(0).max(MAX_SECONDS).optional()
});

const intentSchema = z.discriminatedUnion('intent', [
	z.object({ intent: z.literal('join') }),
	z.object({ intent: z.literal('leave') }),
	z.object({ intent: z.literal('pause') }),
	z.object({ intent: z.literal('unpause') }),
	z.object({ intent: z.literal('seek'), positionSec: z.number() }),
	z.object({ intent: z.literal('stop') }),
	z.object({ intent: z.literal('setRepeat'), mode: z.enum(['off', 'all', 'one']) }),
	z.object({ intent: z.literal('next') }),
	z.object({ intent: z.literal('previous') }),
	z.object({ intent: z.literal('setItem'), entryId: z.string().min(1) }),
	z.object({
		intent: z.literal('queue'),
		entries: z.array(queueEntrySchema),
		mode: z.enum(['next', 'end'])
	}),
	z.object({ intent: z.literal('removeQueue'), entryIds: z.array(z.string()) }),
	z.object({
		intent: z.literal('moveQueue'),
		entryId: z.string().min(1),
		index: z.number().int().min(0)
	}),
	z.object({ intent: z.literal('attachRenderer'), deviceId: z.string().min(1) }),
	z.object({ intent: z.literal('detachRenderer'), deviceId: z.string().min(1).optional() }),
	z.object({ intent: z.literal('setIgnoreWait'), on: z.boolean() }),
	z.object({ intent: z.literal('addMember'), userId: z.string().min(1) }),
	z.object({ intent: z.literal('removeMember'), userId: z.string().min(1) }),
	z.object({ intent: z.literal('addInvite'), userId: z.string().min(1) }),
	z.object({ intent: z.literal('removeInvite'), userId: z.string().min(1) }),
	z.object({ intent: z.literal('setJoinable'), joinable: z.boolean(), name: z.string().optional() })
]);

function memberName(entry: {
	displayUsername?: string | null;
	name?: string | null;
	username?: string | null;
	email?: string | null;
}): string {
	return entry.displayUsername || entry.name || entry.username || entry.email || 'User';
}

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
	const parsed = intentSchema.safeParse(rawBody);
	if (!parsed.success) {
		return Response.json(
			{
				error: 'Invalid playback intent',
				code: 'VALIDATION_ERROR',
				details: parsed.error.issues.map((issue) => ({
					path: issue.path.join('.'),
					message: issue.message
				}))
			},
			{ status: 400 }
		);
	}

	const intent = parsed.data as PlaybackIntent;
	const userId = event.locals.user!.id;
	const ctx: IntentContext = {
		userId,
		userName: memberName(event.locals.user!),
		deviceId: resolved.device.id
	};

	if (intent.intent === 'attachRenderer') {
		const target = await getOwnedDevice(userId, intent.deviceId);
		if (!target) {
			return Response.json(
				{ error: 'Device not found', code: 'DEVICE_NOT_FOUND' },
				{ status: 404 }
			);
		}
		if (!hub.isOnline(target.id)) {
			return Response.json({ error: 'Device is offline', code: 'DEVICE_OFFLINE' }, { status: 409 });
		}
		ctx.targetDeviceName = target.name;
	}

	if (intent.intent === 'addMember' || intent.intent === 'addInvite') {
		const row = db
			.select({
				id: user.id,
				name: user.name,
				displayUsername: user.displayUsername,
				username: user.username,
				email: user.email
			})
			.from(user)
			.where(eq(user.id, intent.userId))
			.get();
		ctx.member = row ? { userId: row.id, name: memberName(row) } : null;
	}

	try {
		const playback = getPlaybackContextService().intent(event.params.id, intent, ctx);
		return Response.json({ playback });
	} catch (error) {
		return playbackErrorResponse(error);
	}
};
