import type { GrabReason } from '#lib/types/grab-reason.js';
import type { AudioGap, ProbedMediaInfo } from '#lib/server/languages/language-shortfall.js';
import type { ScoringProfile, ScoringResult } from '#lib/server/scoring/types.js';
import type { Resolution } from '#lib/server/indexers/parser/types.js';
import type { DesiredQuality } from '#lib/types/library.js';
import type { DecisionAudit } from '../../types.js';

export type UpgradeStatus = 'new' | 'upgrade' | 'sidegrade' | 'downgrade' | 'blocked' | 'rejected';

export type RejectionType =
	| 'identity_mismatch'
	| 'blocklisted'
	| 'banned'
	| 'size_rejected'
	| 'protocol_rejected'
	| 'indexer_not_allowed'
	| 'below_minimum'
	| 'duplicate_hash'
	| 'media_occupied'
	| 'blocked_extension'
	| 'not_upgrade'
	| 'upgrades_disabled'
	| 'pending_delay'
	| 'missing_required_format'
	| 'desired_quality'
	| 'not_monitored';

export interface ReleaseInfo {
	title: string;
	infoHash?: string;
	magnetUrl?: string;
	downloadUrl?: string;
	indexerId?: string;
	indexerName?: string;
	size?: number;
	protocol?: 'torrent' | 'usenet' | 'streaming';
	category?: string;
	/** When the release was first published on the indexer */
	publishDate?: Date;
	/**
	 * Seeding requirement the tracker declared for this release (Cardigann
	 * `minimumratio` / `minimumseedtime`). Seed time is in minutes.
	 */
	minimumRatio?: number;
	minimumSeedTime?: number;
	/** External IDs asserted by the indexer/search result, when available. */
	tmdbId?: number;
	imdbId?: string;
	tvdbId?: number;
}

export interface ExistingFile {
	id: string;
	relativePath: string;
	sceneName?: string | null;
	size?: number | null;
	quality?: { resolution?: string; source?: string; codec?: string; hdr?: string } | null;
	releaseGroup?: string | null;
	episodeIds?: string[] | null;
	/** Set for a file whose title makes a disproved audio claim, see `markMislabelledFiles`. */
	probedAudioLanguages?: string[];
	/** Result of the last probe; none for a file that was never probed. */
	mediaInfo?: ProbedMediaInfo;
	isPlaceholder?: boolean | null;
	/** Set for a file that is proven to lack a wanted audio language. */
	audioGap?: AudioGap;
	/** Why this grab may not close the gap although the release would. */
	audioGapIgnored?: string;
}

export interface MovieTarget {
	type: 'movie';
	movieId: string;
}

export interface EpisodeTarget {
	type: 'episode';
	episodeId: string;
	seriesId: string;
}

export interface SeasonTarget {
	type: 'season';
	seriesId: string;
	seasonNumber: number;
	episodeIds: string[];
}

export interface SeriesTarget {
	type: 'series';
	seriesId: string;
	episodeIds: string[];
}

export type GrabTarget = MovieTarget | EpisodeTarget | SeasonTarget | SeriesTarget;

/**
 * Resolved identity facts about the grab target, used by the (hard)
 * IdentityStage to verify the release actually refers to the target media.
 * Built once by GrabService.resolveTarget; never hand-assembled elsewhere.
 */
export interface TargetIdentityInfo {
	mediaType: 'movie' | 'tv';
	/** Canonical title + original title + curated alternates. */
	titles: string[];
	/** Movie release year / series first-air year. */
	year?: number;
	/** External IDs of the target, used to accept ID-asserted releases. */
	tmdbId?: number;
	imdbId?: string | null;
	tvdbId?: number | null;
	/** Season number when the target is season-scoped. */
	seasonNumber?: number;
	/**
	 * Absolute episode coordinates the target covers. Present for episode,
	 * season, and series targets whose episode scope resolved to concrete
	 * episodes; used for season/episode scope-consistency checks.
	 */
	episodeScope?: { seasonNumber: number; episodeNumber: number }[];
}

export interface GrabDecisionOptions {
	force: boolean;
	skipBlocklist: boolean;
	allowSidegrade: boolean;
	isAutomatic: boolean;
	/**
	 * Explicit hard-override (admin "override rejected release" flows). When
	 * true, the hard stages (blocklist, duplicate-hash, media-occupancy) are
	 * skipped. A manual grab (`isAutomatic: false`) gets this treatment
	 * automatically - see `skipsHardStages`. Identity ignores this flag
	 * entirely, see `identityConfirmed`.
	 */
	overrideHardStages?: boolean;
	/**
	 * A person was shown the identity mismatch of this very release and confirmed
	 * that it is the target. Covers the title and the year, not the season or the
	 * episode. Ignored for automatic grabs.
	 */
	identityConfirmed?: boolean;
	isUpgrade?: boolean;
	/** Why the search wants this release; GrabService derives it when absent. */
	grabReason?: GrabReason;
	/** Why to judge by score alone, also when the existing file lacks a wanted audio language. */
	ignoreAudioGap?: string;
	/**
	 * Take nothing for a title or for episodes that are not monitored at the
	 * moment of the grab. A search knows what was monitored when it started, and
	 * can run for minutes. Not set by the searches a person starts by hand, which
	 * may be for something that is not monitored.
	 */
	requireMonitored?: boolean;
	/** Skip the delay stage - used when processing a release that has already waited its delay period */
	skipDelay?: boolean;
}

export interface GrabDecisionContext {
	release: ReleaseInfo;
	target: GrabTarget;
	existingFiles: ExistingFile[];
	profile: ScoringProfile;
	options: GrabDecisionOptions;
	/** Per-movie desired qualities (multi-quality mode). Movies only. */
	desiredQualities?: Resolution[];
	/** The title's resolution ceiling; nothing above it is grabbed. */
	maxResolution?: DesiredQuality | null;
	/** Ceiling of the people whose open requests this grab is for. */
	requestMaxResolution?: DesiredQuality | null;
	/** Identity facts about the target; drives the hard IdentityStage. */
	targetInfo?: TargetIdentityInfo;
	/** Episodes of a pack that keep the file they have, whatever the release brings. */
	keptEpisodeIds?: ReadonlySet<string>;
	/**
	 * Library files of the episodes that come together in one file, a list for each.
	 * Set when the import takes or leaves that file by what the library has.
	 */
	filesOfOneRelease?: ExistingFile[][];
	computed: {
		scoringResult?: ScoringResult;
		candidateScore?: number;
		existingScore?: number;
		upgradeStatus?: UpgradeStatus;
		takenForLanguages?: string[];
		isBanned?: boolean;
		bannedReasons?: string[];
		sizeRejected?: boolean;
		sizeRejectionReason?: string;
		protocolRejected?: boolean;
		protocolRejectionReason?: string;
		meetsMinimum?: boolean;
	};
}

export interface UpgradeStats {
	improved: number;
	unchanged: number;
	downgraded: number;
	newEpisodes: number;
}

export interface GrabDecision {
	accepted: boolean;
	reason: string;
	rejectionType?: RejectionType;
	upgradeStatus: UpgradeStatus;
	scores: { candidate: number; existing?: number; improvement?: number };
	upgradeStats?: UpgradeStats;
	/** The missing audio languages, when only they make the release an upgrade. */
	takenForLanguages?: string[];
	audit: DecisionAudit;
}
