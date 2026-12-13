/**
 * XMLTV EPG Generator for Live TV
 *
 * Generates an XMLTV-format Electronic Program Guide for Plex/Jellyfin/Emby.
 * Matches the M3U playlist tvg-id values for channel mapping.
 *
 * GET /api/livetv/epg.xml
 * GET /api/livetv/epg.xml?hours=48 (default: 24)
 */

import type { RequestHandler } from './$types';
import { channelLineupService } from '#lib/server/livetv/lineup/ChannelLineupService.js';
import { getEpgService } from '#lib/server/livetv/epg/EpgService.js';
import {
	buildResolvedPlanForLineup,
	mapGuideDataToRequestedChannels,
	matchLocalizedText
} from '#lib/server/livetv/epg/epg-utils.js';
import { createChildLogger } from '#lib/logging/index.js';
import type {
	ChannelLineupItemWithDetails,
	EpgLocalizedText,
	EpgProgram
} from '#lib/types/livetv.js';
import { normalizeLanguageTag } from '#lib/server/languages/normalize.js';
import { resolveChannelNumber } from '#lib/livetv/channel-number.js';

const logger = createChildLogger({ module: 'LiveTvEpgXml', logDomain: 'livetv' });

/**
 * Format a Date as XMLTV timestamp (YYYYMMDDHHmmss +ZZZZ)
 */
function formatXmltvTimestamp(date: Date): string {
	const year = date.getUTCFullYear();
	const month = String(date.getUTCMonth() + 1).padStart(2, '0');
	const day = String(date.getUTCDate()).padStart(2, '0');
	const hours = String(date.getUTCHours()).padStart(2, '0');
	const minutes = String(date.getUTCMinutes()).padStart(2, '0');
	const seconds = String(date.getUTCSeconds()).padStart(2, '0');

	return `${year}${month}${day}${hours}${minutes}${seconds} +0000`;
}

/**
 * Escape special XML characters
 */
function escapeXml(text: string): string {
	return (
		text
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&apos;')
			// eslint-disable-next-line no-control-regex
			.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
	); // Remove invalid XML characters
}

/**
 * Build channel element for XMLTV
 */
function buildChannelXml(item: ChannelLineupItemWithDetails): string {
	const channelId = item.epgId || item.id;
	const displayName = escapeXml(item.displayName);
	const logo = item.displayLogo ? escapeXml(item.displayLogo) : null;
	const channelNumber = resolveChannelNumber({
		channelNumber: item.channelNumber,
		providerNumber: item.channel.number,
		position: item.position
	});

	const lines: string[] = [`  <channel id="${escapeXml(channelId)}">`];
	lines.push(`    <display-name>${displayName}</display-name>`);
	// Plex reads a numeric alias as the channel number without changing the XMLTV ID.
	lines.push(`    <display-name>${channelNumber}</display-name>`);

	if (logo) {
		lines.push(`    <icon src="${logo}" />`);
	}

	lines.push('  </channel>');

	return lines.join('\n');
}

/**
 * Pick the stored XMLTV variant matching the requested display language
 * (exact canonical tag, then base-tag match). Falls back to the first stored
 * variant, then the plain column. `lang` is omitted when unknown rather than
 * lying with "en".
 */
function pickLocalized(
	entries: EpgLocalizedText[] | null | undefined,
	requestedLang: string | null,
	fallback: string
): { text: string; lang: string | null } {
	const match =
		entries && requestedLang && requestedLang !== 'und'
			? matchLocalizedText(entries, requestedLang)
			: undefined;
	return match ?? entries?.[0] ?? { text: fallback, lang: null };
}

function localizedElement(
	tag: 'title' | 'sub-title' | 'desc' | 'category' | 'premiere',
	localized: { text: string; lang: string | null }
): string {
	const langAttr = localized.lang ? ` lang="${escapeXml(localized.lang)}"` : '';
	return `    <${tag}${langAttr}>${escapeXml(localized.text)}</${tag}>`;
}

/**
 * Build programme element for XMLTV
 */
function buildProgrammeXml(
	program: EpgProgram,
	channelXmlId: string,
	requestedLang: string | null
): string {
	const start = formatXmltvTimestamp(new Date(program.startTime));
	const stop = formatXmltvTimestamp(new Date(program.endTime));

	const lines: string[] = [
		`  <programme start="${start}" stop="${stop}" channel="${escapeXml(channelXmlId)}">`
	];
	const metadata = program.dvrMetadata;

	// Title (required)
	lines.push(
		localizedElement('title', pickLocalized(program.titleI18n, requestedLang, program.title))
	);

	if (metadata?.episodeTitles?.length) {
		lines.push(
			localizedElement('sub-title', pickLocalized(metadata.episodeTitles, requestedLang, ''))
		);
	}

	// Description
	if (program.description) {
		lines.push(
			localizedElement(
				'desc',
				pickLocalized(program.descriptionI18n, requestedLang, program.description)
			)
		);
	}

	// Credits (director and actors)
	if (program.director || program.actor) {
		lines.push('    <credits>');
		if (program.director) {
			lines.push(`      <director>${escapeXml(program.director)}</director>`);
		}
		if (program.actor) {
			// Actors may be comma-separated
			const actors = program.actor
				.split(',')
				.map((a) => a.trim())
				.filter(Boolean);
			for (const actor of actors) {
				lines.push(`      <actor>${escapeXml(actor)}</actor>`);
			}
		}
		lines.push('    </credits>');
	}

	if (metadata?.date) {
		lines.push(`    <date>${escapeXml(metadata.date)}</date>`);
	}

	if (program.category) {
		lines.push(
			localizedElement(
				'category',
				pickLocalized(program.categoryI18n, requestedLang, program.category)
			)
		);
	}

	// shortcut: local IDs differ across airings or rebuilt rows; prefer source episode IDs.
	const episodeNumbers = metadata?.episodeNumbers?.length
		? metadata.episodeNumbers
		: [{ system: 'dd_progid', value: program.id }];
	for (const { system, value } of episodeNumbers) {
		const systemAttr = system ? ` system="${escapeXml(system)}"` : '';
		lines.push(`    <episode-num${systemAttr}>${escapeXml(value)}</episode-num>`);
	}
	if (metadata?.previouslyShown) {
		const { start, channel } = metadata.previouslyShown;
		const startAttr = start ? ` start="${escapeXml(start)}"` : '';
		const channelAttr = channel ? ` channel="${escapeXml(channel)}"` : '';
		lines.push(`    <previously-shown${startAttr}${channelAttr} />`);
	}
	if (metadata?.premiere) lines.push(localizedElement('premiere', metadata.premiere));
	if (metadata?.new) lines.push('    <new />');

	lines.push('  </programme>');

	return lines.join('\n');
}

export const GET: RequestHandler = async ({ url }) => {
	try {
		// Get lookahead hours from query (default 24, max 168 = 1 week)
		const hoursParam = url.searchParams.get('hours');
		const hours = Math.min(168, Math.max(1, parseInt(hoursParam || '24', 10) || 24));

		// Optional display language: selects the stored XMLTV @lang variant per
		// programme; when absent the first stored variant is emitted with its
		// real language tag (never a fabricated "en").
		const requestedLang = normalizeLanguageTag(url.searchParams.get('lang'));

		// Get user's lineup
		const lineup = await channelLineupService.getLineup();

		if (lineup.length === 0) {
			logger.debug('[EPG XML] No channels in lineup');
			return new Response(
				'<?xml version="1.0" encoding="UTF-8"?>\n<tv generator-info-name="Cinephage"></tv>',
				{
					status: 200,
					headers: {
						'Content-Type': 'application/xml',
						'Content-Disposition': 'inline; filename="cinephage-epg.xml"'
					}
				}
			);
		}

		// Get EPG data for all lineup channels
		const epgService = getEpgService();
		const resolvedPlan = buildResolvedPlanForLineup(lineup);
		const now = new Date();
		const end = new Date(now.getTime() + hours * 60 * 60 * 1000);

		const epgData = mapGuideDataToRequestedChannels(
			resolvedPlan,
			epgService.getGuideData(resolvedPlan.sourceChannelIds, now, end, undefined, {
				includeExportMetadata: true
			})
		);

		// Build channel ID mapping (channelId -> xmlId)
		const channelXmlIdMap = new Map<string, string>();
		for (const item of lineup) {
			channelXmlIdMap.set(item.channelId, item.epgId || item.id);
		}

		// Build XMLTV document
		const xmlLines: string[] = [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<tv generator-info-name="Cinephage" generator-info-url="https://github.com/cinephage">'
		];

		// Add channel definitions
		for (const item of lineup) {
			xmlLines.push(buildChannelXml(item));
		}

		// Add programmes
		let programCount = 0;
		for (const [channelId, programs] of epgData) {
			const xmlId = channelXmlIdMap.get(channelId);
			if (!xmlId) continue;

			for (const program of programs) {
				xmlLines.push(buildProgrammeXml(program, xmlId, requestedLang));
				programCount++;
			}
		}

		xmlLines.push('</tv>');

		const xml = xmlLines.join('\n');

		logger.debug(
			{
				channels: lineup.length,
				programs: programCount,
				hours
			},
			'[EPG XML] Generated XMLTV'
		);

		return new Response(xml, {
			status: 200,
			headers: {
				'Content-Type': 'application/xml',
				'Content-Disposition': 'inline; filename="cinephage-epg.xml"',
				'Cache-Control': 'public, max-age=3600' // Cache for 1 hour
			}
		});
	} catch (error) {
		logger.error('[EPG XML] Failed to generate XMLTV', error);
		return new Response(
			JSON.stringify({ error: error instanceof Error ? error.message : 'Failed to generate EPG' }),
			{
				status: 500,
				headers: { 'Content-Type': 'application/json' }
			}
		);
	}
};
