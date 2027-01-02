/** Translates the delay profiles of Radarr and Sonarr. */

import { ARR_APP_NAMES, type ArrApp, type ArrDelayIssue } from '#lib/shared/arr-import.js';
import type { ArrDelayProfile, ArrTag } from './ArrClient.js';

export interface ConvertedDelay {
	id: number;
	/** They have no name there: this one tells them apart, and the next import knows it again. */
	name: string;
	/** The titles with one of these get it; all the others without any. */
	tags: number[];
	usenetDelay: number;
	torrentDelay: number;
	preferredProtocol: 'usenet' | 'torrent' | undefined;
	bypassIfHighestQuality: boolean;
	issues: ArrDelayIssue[];
}

/** In the order the app tries them, the one for everything last. */
export function convertDelays(
	app: ArrApp,
	profiles: ArrDelayProfile[],
	tags: ArrTag[]
): ConvertedDelay[] {
	const labels = new Map(tags.map(({ id, label }) => [id, label]));
	return [...profiles]
		.sort((a, b) => a.order - b.order)
		.map((profile) => {
			const ids = profile.tags ?? [];
			const names = ids.map((id) => labels.get(id) ?? String(id)).sort();
			const usenetDelay = Math.max(0, profile.usenetDelay);
			const torrentDelay = Math.max(0, profile.torrentDelay);
			const preferred =
				profile.preferredProtocol === 'usenet' || profile.preferredProtocol === 'torrent'
					? profile.preferredProtocol
					: undefined;
			const preferredDelay = preferred === 'usenet' ? usenetDelay : torrentDelay;
			// Here the preferred protocol never waits; there it waits as long as its delay says.
			const keepsPreferred = preferred !== undefined && preferredDelay === 0;

			const issues: ArrDelayIssue[] = [];
			const isOn = usenetDelay > 0 || torrentDelay > 0;
			if (!profile.enableUsenet || !profile.enableTorrent) issues.push('protocol_off');
			if (preferred && !keepsPreferred) issues.push('preferred');
			if (isOn && profile.bypassIfHighestQuality) issues.push('highest_quality');
			// The scores here also count the quality, so the same number would let everything through.
			if (isOn && profile.bypassIfAboveCustomFormatScore) issues.push('score');
			return {
				id: profile.id,
				name: [ARR_APP_NAMES[app], names.join(', ')].filter(Boolean).join(': '),
				tags: ids,
				usenetDelay,
				torrentDelay,
				preferredProtocol: keepsPreferred ? preferred : undefined,
				bypassIfHighestQuality: profile.bypassIfHighestQuality,
				issues
			};
		});
}

/** The profile the app would use for a title. */
export function delayFor(
	title: { tags?: number[] },
	profiles: ConvertedDelay[]
): ConvertedDelay | undefined {
	return profiles.find(
		({ tags }) => tags.length === 0 || tags.some((tag) => title.tags?.includes(tag))
	);
}
