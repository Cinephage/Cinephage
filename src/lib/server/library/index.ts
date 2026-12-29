/**
 * Library Module
 *
 * Re-exports all library services for easy importing.
 */

export { mediaInfoService, MediaInfoService, isVideoFile } from './media-info.js';
export {
	diskScanService,
	DiskScanService,
	type ScanProgress,
	type ScanResult,
	type DiscoveredFile
} from './disk-scan.js';
export { mediaMatcherService, MediaMatcherService, type MatchResult } from './media-matcher.js';
export { libraryWatcherService, LibraryWatcherService } from './library-watcher.js';
export {
	librarySchedulerService,
	LibrarySchedulerService,
	getLibraryScheduler
} from './library-scheduler.js';
export {
	validateRootFolder,
	getEffectiveScoringProfileId,
	fetchMovieDetails,
	fetchMovieExternalIds,
	fetchSeriesDetails,
	fetchSeriesExternalIds,
	triggerMovieSearch,
	triggerSeriesSearch
} from './LibraryAddService.js';
export { unmatchedFileService, UnmatchedFileService } from './unmatched-file-service.js';
export { getLibraryEntityService, LibraryEntityService } from './LibraryEntityService.js';
export {
	LIBRARY_JOB_TYPES,
	LIBRARY_JOB_STATUSES,
	LibraryJobService,
	libraryJobService,
	type LibraryJobType,
	type LibraryJobStatus,
	type EnqueueLibraryJobInput
} from './jobs/index.js';
