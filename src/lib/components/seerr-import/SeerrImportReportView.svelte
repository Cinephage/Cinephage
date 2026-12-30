<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import type {
		SeerrImportReport,
		SeerrSkipReason,
		SeerrSourceStatus
	} from '#lib/shared/seerr-import.js';

	interface Props {
		file: string;
		report: SeerrImportReport;
	}

	let { file, report }: Props = $props();

	const REASONS: Record<SeerrSkipReason, () => string> = {
		already_imported: m.seerrImport_skipAlreadyImported,
		already_requested: m.seerrImport_skipAlreadyRequested,
		unmatched_user: m.seerrImport_skipUnmatchedUser,
		'4k': m.seerrImport_skip4k,
		unsupported_type: m.seerrImport_skipUnsupportedType,
		missing_media: m.seerrImport_skipMissingMedia,
		no_seasons: m.seerrImport_skipNoSeasons,
		unknown_status: m.seerrImport_skipUnknownStatus,
		order_unknown: m.seerrImport_skipOrderUnknown,
		invalid_date: m.seerrImport_skipInvalidDate
	};

	const SOURCE: Record<SeerrSourceStatus, () => string> = {
		pending: m.requests_status_pending,
		approved: m.requests_status_approved,
		declined: m.requests_status_declined,
		failed: m.requests_status_failed,
		completed: m.seerrImport_statusCompleted
	};

	const TARGET: Record<SeerrImportReport['requests']['statuses'][number]['to'], () => string> = {
		pending: m.requests_status_pending,
		approved: m.requests_status_approved,
		awaiting_target: m.requests_status_awaiting_target,
		fulfilled: m.requests_status_fulfilled,
		declined: m.requests_status_declined,
		failed: m.requests_status_failed,
		expired: m.requests_status_expired,
		cancelled: m.requests_status_cancelled
	};

	// A tab left open over an upgrade can get a code it has no text for.
	const skipped = $derived(Object.entries(report.requests.skipped) as [SeerrSkipReason, number][]);
	// Both count this import and the earlier ones.
	const named = $derived(report.requests.named + report.requests.namedBefore);
	const unnamed = $derived(report.requests.withoutTitle + report.requests.unnamedBefore - named);
	const counts = $derived({ total: report.requests.total, imported: report.requests.imported });
</script>

<SettingsSection
	title={report.applied ? m.seerrImport_importedFrom({ file }) : m.seerrImport_previewOf({ file })}
>
	<div class="space-y-4 text-sm" aria-live="polite">
		<div>
			<p>
				{report.applied ? m.seerrImport_countsApplied(counts) : m.seerrImport_counts(counts)}
			</p>
			<p>{m.seerrImport_matched({ count: report.users.matched })}</p>
			{#if report.applied}
				{#if named + unnamed > 0}
					<p>{m.seerrImport_named({ count: named })}</p>
					<p>{m.seerrImport_unnamed({ count: unnamed })}</p>
				{/if}
			{:else}
				{#if report.requests.withoutTitle > 0}
					<p>{m.seerrImport_withoutTitle({ count: report.requests.withoutTitle })}</p>
				{/if}
				{#if report.requests.unnamedBefore > 0}
					<p>{m.seerrImport_unnamedBefore({ count: report.requests.unnamedBefore })}</p>
				{/if}
			{/if}
		</div>

		{#if report.requests.statuses.length > 0}
			<div class="overflow-x-auto">
				<table class="table table-sm">
					<caption class="text-left font-medium">{m.seerrImport_statuses()}</caption>
					<thead>
						<tr>
							<th>{m.seerrImport_from()}</th>
							<th>{m.seerrImport_to()}</th>
							<th class="text-right">{m.common_movies()}</th>
							<th class="text-right">{m.common_tvShows()}</th>
						</tr>
					</thead>
					<tbody>
						{#each report.requests.statuses as row (`${row.from}:${row.to}`)}
							<tr>
								<td>{SOURCE[row.from]?.() ?? row.from}</td>
								<td>{TARGET[row.to]?.() ?? row.to}</td>
								<td class="text-right">{row.movie}</td>
								<td class="text-right">{row.series}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}

		{#if skipped.length > 0}
			<div>
				<p class="font-medium">{m.seerrImport_skipped()}</p>
				<ul class="mt-1 list-disc pl-5 text-base-content/70">
					{#each skipped as [reason, count] (reason)}
						<li>{REASONS[reason]?.() ?? reason}: {count}</li>
					{/each}
				</ul>
			</div>
		{/if}

		{#if report.users.unmatched.length > 0}
			<div>
				<p class="font-medium">{m.seerrImport_unmatched()}</p>
				<ul class="mt-1 max-h-64 list-disc overflow-y-auto pl-5 text-base-content/70">
					{#each report.users.unmatched as person (person.seerrId)}
						<li>{person.name} ({m.seerrImport_unmatchedRequests({ count: person.requests })})</li>
					{/each}
				</ul>
			</div>
		{/if}
	</div>
</SettingsSection>
