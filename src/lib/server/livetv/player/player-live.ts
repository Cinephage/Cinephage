/** Read model for the player Live TV contract: channels, guide and capability info. */

import { inArray, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { epgPrograms } from '#lib/server/db/schema.js';
import { resolveChannelNumber } from '#lib/livetv/channel-number.js';
import { channelLineupService } from '#lib/server/livetv/lineup/index.js';
import { getEpgService } from '#lib/server/livetv/epg/EpgService.js';
import {
	buildResolvedEpgChannelPlan,
	mapGuideDataToRequestedChannels
} from '#lib/server/livetv/epg/epg-utils.js';
import { resolveLineupNowNext } from '#lib/server/livetv/epg/lineup-now-next.js';
import type {
	ChannelLineupItemWithDetails,
	ChannelNowNext,
	EpgProgram,
	EpgProgramWithProgress
} from '#lib/types/livetv.js';

export const PLAYER_CHANNEL_PAGE_DEFAULT = 200;
export const PLAYER_CHANNEL_PAGE_MAX = 500;
export const PLAYER_GUIDE_DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const PLAYER_GUIDE_MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface PlayerProgramme {
	id: string;
	title: string;
	description: string | null;
	category: string | null;
	start: string;
	end: string;
	duration: number;
}

export interface PlayerNowProgramme extends PlayerProgramme {
	progress: number;
}

export interface PlayerChannelCategory {
	id: string;
	name: string;
	color: string | null;
}

export interface PlayerChannel {
	id: string;
	number: number;
	name: string;
	logo: string | null;
	category: PlayerChannelCategory | null;
	now: PlayerNowProgramme | null;
	next: PlayerProgramme | null;
}

export interface PlayerInfo {
	enabled: boolean;
	channelCount: number;
	capabilities: { hls: boolean; ts: boolean; catchup: boolean; categories: boolean };
	guide: { start: string | null; end: string | null };
	serverTime: string;
}

export interface ListPlayerChannelsOptions {
	q?: string | null;
	category?: string | null;
	ids?: string[] | null;
	start?: number;
	limit?: number;
}

export interface PlayerGuideOptions {
	start: Date;
	end: Date;
	channelIds?: string[] | null;
	lang?: string | null;
}

export interface PlayerGuide {
	start: string;
	end: string;
	channels: string[];
	programmes: Record<string, PlayerProgramme[]>;
}

function toPlayerProgramme(program: EpgProgram): PlayerProgramme {
	return {
		id: program.id,
		title: program.title,
		description: program.description,
		category: program.category,
		start: program.startTime,
		end: program.endTime,
		duration: program.duration
	};
}

function toPlayerNowProgramme(program: EpgProgramWithProgress): PlayerNowProgramme {
	return { ...toPlayerProgramme(program), progress: program.progress };
}

function toPlayerChannel(
	item: ChannelLineupItemWithDetails,
	entry?: ChannelNowNext
): PlayerChannel {
	const number = resolveChannelNumber({
		channelNumber: item.channelNumber,
		providerNumber: item.channel?.number ?? null,
		position: item.position
	});

	return {
		id: item.id,
		number,
		name: item.displayName,
		logo: item.displayLogo,
		category: item.category
			? { id: item.category.id, name: item.category.name, color: item.category.color }
			: null,
		now: entry?.now ? toPlayerNowProgramme(entry.now) : null,
		next: entry?.next ? toPlayerProgramme(entry.next) : null
	};
}

export async function getPlayerInfo(): Promise<PlayerInfo> {
	const lineup = await channelLineupService.getLineup();
	const sourceChannelIds = [
		...new Set(lineup.map((item) => item.epgSourceChannelId ?? item.channelId))
	];

	let guideStart: string | null = null;
	let guideEnd: string | null = null;
	if (sourceChannelIds.length > 0) {
		const bounds = db
			.select({
				start: sql<string | null>`min(${epgPrograms.startTime})`,
				end: sql<string | null>`max(${epgPrograms.endTime})`
			})
			.from(epgPrograms)
			.where(inArray(epgPrograms.channelId, sourceChannelIds))
			.get();
		guideStart = bounds?.start ?? null;
		guideEnd = bounds?.end ?? null;
	}

	return {
		enabled: lineup.length > 0,
		channelCount: lineup.length,
		capabilities: { hls: true, ts: true, catchup: false, categories: true },
		guide: { start: guideStart, end: guideEnd },
		serverTime: new Date().toISOString()
	};
}

export async function listPlayerChannels(
	options: ListPlayerChannelsOptions = {}
): Promise<{ total: number; channels: PlayerChannel[] }> {
	const lineup = await channelLineupService.getLineup();
	const nowNext = resolveLineupNowNext(lineup);
	let channels = lineup.map((item) => toPlayerChannel(item, nowNext.get(item.id)));

	const ids = (options.ids ?? []).map((id) => id.trim()).filter(Boolean);
	if (ids.length > 0) {
		const wanted = new Set(ids);
		channels = channels.filter((channel) => wanted.has(channel.id));
	}

	const q = options.q?.trim().toLocaleLowerCase();
	if (q) {
		channels = channels.filter((channel) => channel.name.toLocaleLowerCase().includes(q));
	}

	const category = options.category?.trim().toLocaleLowerCase();
	if (category) {
		channels = channels.filter(
			(channel) =>
				channel.category !== null &&
				(channel.category.id.toLocaleLowerCase() === category ||
					channel.category.name.toLocaleLowerCase() === category)
		);
	}

	const total = channels.length;
	const start = Math.max(options.start ?? 0, 0);
	const limit = Math.min(
		Math.max(options.limit ?? PLAYER_CHANNEL_PAGE_DEFAULT, 1),
		PLAYER_CHANNEL_PAGE_MAX
	);
	return { total, channels: channels.slice(start, start + limit) };
}

export async function getPlayerChannel(id: string): Promise<PlayerChannel | null> {
	const item = await channelLineupService.getChannelById(id);
	if (!item) return null;
	const nowNext = resolveLineupNowNext([item]);
	return toPlayerChannel(item, nowNext.get(item.id));
}

export async function getPlayerGuide(options: PlayerGuideOptions): Promise<PlayerGuide> {
	const lineup = await channelLineupService.getLineup();
	const wantedIds = (options.channelIds ?? []).map((id) => id.trim()).filter(Boolean);
	const selected =
		wantedIds.length > 0 ? lineup.filter((item) => new Set(wantedIds).has(item.id)) : lineup;

	const plan = buildResolvedEpgChannelPlan(
		selected.map((item) => item.channelId),
		selected.map((item) => ({
			channelId: item.channelId,
			epgSourceChannelId: item.epgSourceChannelId
		}))
	);
	const guideData = getEpgService().getGuideData(
		plan.sourceChannelIds,
		options.start,
		options.end,
		options.lang ?? null
	);
	const mapped = mapGuideDataToRequestedChannels(plan, guideData);

	const programmes: Record<string, PlayerProgramme[]> = {};
	for (const item of selected) {
		programmes[item.id] = (mapped.get(item.channelId) ?? []).map(toPlayerProgramme);
	}

	return {
		start: options.start.toISOString(),
		end: options.end.toISOString(),
		channels: selected.map((item) => item.id),
		programmes
	};
}
