/**
 * NZBGet's JSON-RPC answers in the shapes a running NZBGet 26.3 sends for
 * `history` and `listgroups` (see also https://nzbget.com/documentation/api/),
 * and a fetch stand-in that serves them. Tests can then run the real
 * NZBGetClient. All names are made up.
 */
import { vi } from 'vitest';

/** One entry of the answer to `history`, for a download that finished well. */
export function nzbgetHistoryItem(overrides: Record<string, unknown> = {}) {
	return {
		NZBID: 7,
		ID: 7,
		Kind: 'NZB',
		NZBFilename: 'Example.Release.nzb',
		Name: 'Example.Release',
		NZBName: 'Example.Release',
		NZBNicename: 'Example.Release',
		URL: '',
		RetryData: false,
		Log: [],
		HistoryTime: 1_700_000_000,
		DestDir: '/downloads/completed/Example.Release',
		FinalDir: '',
		Category: 'movies',
		FileSizeLo: 100 * 1024,
		FileSizeHi: 0,
		FileSizeMB: 0,
		FileCount: 1,
		RemainingFileCount: 0,
		MinPostTime: 1_690_000_000,
		MaxPostTime: 1_690_000_000,
		TotalArticles: 1,
		SuccessArticles: 1,
		FailedArticles: 0,
		Health: 1000,
		CriticalHealth: 898,
		Deleted: false,
		DownloadedSizeLo: 100 * 1024,
		DownloadedSizeHi: 0,
		DownloadedSizeMB: 0,
		DownloadTimeSec: 1,
		PostTotalTimeSec: 1,
		ParTimeSec: 0,
		RepairTimeSec: 0,
		UnpackTimeSec: 0,
		MessageCount: 0,
		DupeKey: '',
		DupeScore: 0,
		DupeMode: 'SCORE',
		Status: 'SUCCESS/UNPACK',
		ParStatus: 'NONE',
		ExParStatus: 'NONE',
		UnpackStatus: 'SUCCESS',
		UrlStatus: 'NONE',
		ScriptStatus: 'NONE',
		ScriptStatuses: [],
		MoveStatus: 'SUCCESS',
		DeleteStatus: 'NONE',
		MarkStatus: 'NONE',
		ExtraParBlocks: 0,
		Parameters: [{ Name: '*Unpack:', Value: 'yes' }],
		ServerStats: [{ ServerID: 1, SuccessArticles: 1, FailedArticles: 0 }],
		...overrides
	};
}

/** One entry of the answer to `listgroups`, for a download half done. */
export function nzbgetGroup(overrides: Record<string, unknown> = {}) {
	return {
		NZBID: 8,
		FirstID: 8,
		LastID: 8,
		NZBFilename: 'Other.Release.nzb',
		NZBName: 'Other.Release',
		Kind: 'NZB',
		URL: '',
		DestDir: '/downloads/intermediate/Other.Release.#8',
		FinalDir: '',
		Category: 'movies',
		FileSizeLo: 1000,
		FileSizeHi: 0,
		FileSizeMB: 0,
		RemainingSizeLo: 500,
		RemainingSizeHi: 0,
		RemainingSizeMB: 0,
		PausedSizeLo: 0,
		PausedSizeHi: 0,
		PausedSizeMB: 0,
		FileCount: 2,
		RemainingFileCount: 1,
		RemainingParCount: 0,
		MinPriority: 0,
		MaxPriority: 0,
		ActiveDownloads: 1,
		Status: 'DOWNLOADING',
		ParStatus: 'NONE',
		ExParStatus: 'NONE',
		UnpackStatus: 'NONE',
		MoveStatus: 'NONE',
		ScriptStatus: 'NONE',
		DeleteStatus: 'NONE',
		MarkStatus: 'NONE',
		UrlStatus: 'NONE',
		Deleted: false,
		NZBNicename: 'Other.Release',
		MinPostTime: 1_690_000_000,
		MaxPostTime: 1_690_000_000,
		TotalArticles: 2,
		SuccessArticles: 1,
		FailedArticles: 0,
		Health: 1000,
		CriticalHealth: 898,
		DownloadedSizeLo: 500,
		DownloadedSizeHi: 0,
		DownloadedSizeMB: 0,
		DownloadTimeSec: 1,
		PostTotalTimeSec: 0,
		ParTimeSec: 0,
		RepairTimeSec: 0,
		UnpackTimeSec: 0,
		MessageCount: 0,
		ExtraParBlocks: 0,
		DupeKey: '',
		DupeScore: 0,
		DupeMode: 'SCORE',
		Parameters: [{ Name: '*Unpack:', Value: 'yes' }],
		ScriptStatuses: [],
		ServerStats: [],
		PostInfoText: 'NONE',
		PostStageProgress: 0,
		PostStageTimeSec: 0,
		Log: [],
		...overrides
	};
}

/**
 * Serve NZBGet over a stubbed `fetch`. `answers` holds the result of each
 * method. Returns the calls made, so a test can check what was sent.
 */
export function stubNzbget(answers: Record<string, unknown>) {
	const calls: Array<{ method: string; params: unknown[] }> = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_url: string, init: { body: string }) => {
			const call = JSON.parse(init.body) as { method: string; params: unknown[] };
			calls.push(call);
			return Response.json({ version: '1.1', result: answers[call.method] ?? [] });
		})
	);
	return calls;
}
