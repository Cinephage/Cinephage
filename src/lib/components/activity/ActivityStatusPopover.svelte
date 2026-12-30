<script lang="ts">
	import { type UnifiedActivity } from '#lib/types/activity.js';
	import { statusConfig, getStatusLabel, isDebridMaterializing } from './activity-display-utils.js';

	interface Props {
		activity: UnifiedActivity;
		compactLabel?: string;
		mobileCompactLabel?: string;
	}

	let { activity, compactLabel, mobileCompactLabel }: Props = $props();

	const config = $derived(statusConfig[activity.status] || statusConfig.no_results);

	/** Only the icon carries the colour: a list of finished downloads stays quiet. */
	const ICON_TONES: Record<string, string> = {
		'badge-success': 'text-success',
		'badge-info': 'text-info',
		'badge-warning': 'text-warning',
		'badge-error': 'text-error'
	};

	const StatusIcon = $derived(config.icon);
</script>

{#if activity.status === 'downloading' && activity.downloadProgress !== undefined && !isDebridMaterializing(activity)}
	<span class="flex items-center gap-2 text-sm tabular-nums">
		<progress
			class="progress hidden w-20 progress-info sm:block"
			value={activity.downloadProgress}
			max="100"
			aria-label={config.label}
		></progress>
		<span class="w-9">{activity.downloadProgress}%</span>
	</span>
{:else}
	<span class="flex items-center gap-1.5 text-sm whitespace-nowrap">
		<StatusIcon
			class="h-4 w-4 shrink-0 {ICON_TONES[config.variant] ??
				'text-base-content/60'} {activity.status === 'searching' ? 'animate-spin' : ''}"
		/>
		<span class={config.variant === 'badge-error' ? 'font-medium text-error' : ''}>
			{#if mobileCompactLabel && compactLabel}
				<span class="sm:hidden">{mobileCompactLabel}</span>
				<span class="hidden sm:inline">{compactLabel}</span>
			{:else}
				{compactLabel ?? getStatusLabel(activity, config.label)}
			{/if}
		</span>
	</span>
{/if}
