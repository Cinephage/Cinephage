<script lang="ts">
	import type { Snippet } from 'svelte';
	import { ArrowDown, ArrowUp, GripVertical, PinOff } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { DASHBOARD_CARD_WIDTHS, type DashboardCardWidth } from '#lib/shared/dashboard-layout.js';

	/** The handles around a card while the user arranges the home page. */
	interface Props {
		label: string;
		width: DashboardCardWidth;
		dragging: boolean;
		dropSide: 'before' | 'after' | null;
		canMoveUp: boolean;
		canMoveDown: boolean;
		onMove: (step: 1 | -1) => void;
		onWidth: (width: DashboardCardWidth) => void;
		onUnpin: () => void;
		onDragStart: () => void;
		onDragEnd: () => void;
		onDragOver: (after: boolean) => void;
		onDrop: () => void;
		children: Snippet;
	}

	let {
		label,
		width,
		dragging,
		dropSide,
		canMoveUp,
		canMoveDown,
		onMove,
		onWidth,
		onUnpin,
		onDragStart,
		onDragEnd,
		onDragOver,
		onDrop,
		children
	}: Props = $props();

	const WIDTH_LABELS: Record<DashboardCardWidth, () => string> = {
		full: m.dashboard_customize_widthFull,
		main: m.dashboard_customize_widthMain,
		half: m.dashboard_customize_widthHalf,
		side: m.dashboard_customize_widthSide
	};

	let frame = $state<HTMLElement | null>(null);

	function handleDragStart(event: DragEvent) {
		if (!event.dataTransfer) return;
		event.dataTransfer.effectAllowed = 'move';
		// Firefox starts no drag without data.
		event.dataTransfer.setData('text/plain', label);
		if (frame) event.dataTransfer.setDragImage(frame, 16, 16);
		onDragStart();
	}

	function handleDragOver(event: DragEvent) {
		if (!frame) return;
		event.preventDefault();
		const box = frame.getBoundingClientRect();
		onDragOver(event.clientY > box.top + box.height / 2);
	}
</script>

<div
	bind:this={frame}
	role="group"
	aria-label={label}
	class={[
		'relative rounded-box p-2 outline-2 -outline-offset-2 outline-base-content/25 outline-dashed',
		{ 'opacity-40': dragging }
	]}
	ondragover={handleDragOver}
	ondrop={(event) => {
		event.preventDefault();
		onDrop();
	}}
>
	{#if dropSide}
		<div
			class={[
				'absolute inset-x-0 h-1 rounded-full bg-primary',
				dropSide === 'before' ? '-top-3.5' : '-bottom-3.5'
			]}
		></div>
	{/if}
	<div class="mb-2 flex flex-wrap items-center gap-1">
		<!-- Dragging needs a mouse; the arrows do the same with a finger or a keyboard. -->
		<div
			role="presentation"
			draggable="true"
			class="flex min-w-0 flex-1 cursor-grab items-center gap-1.5 py-1 active:cursor-grabbing"
			ondragstart={handleDragStart}
			ondragend={onDragEnd}
		>
			<GripVertical class="h-4 w-4 shrink-0 text-base-content/60" />
			<span class="truncate text-sm font-medium">{label}</span>
		</div>
		<select
			class="select w-auto select-sm max-xl:hidden"
			aria-label={m.dashboard_customize_width()}
			value={width}
			onchange={(event) => onWidth(event.currentTarget.value as DashboardCardWidth)}
		>
			{#each DASHBOARD_CARD_WIDTHS as option (option)}
				<option value={option}>{WIDTH_LABELS[option]()}</option>
			{/each}
		</select>
		<button
			type="button"
			class="btn btn-square btn-ghost btn-sm"
			disabled={!canMoveUp}
			title={m.action_moveUp()}
			aria-label={m.action_moveUp()}
			onclick={() => onMove(-1)}
		>
			<ArrowUp class="h-4 w-4" />
		</button>
		<button
			type="button"
			class="btn btn-square btn-ghost btn-sm"
			disabled={!canMoveDown}
			title={m.action_moveDown()}
			aria-label={m.action_moveDown()}
			onclick={() => onMove(1)}
		>
			<ArrowDown class="h-4 w-4" />
		</button>
		<button
			type="button"
			class="btn btn-square btn-ghost btn-sm"
			title={m.dashboard_customize_unpin()}
			aria-label={m.dashboard_customize_unpin()}
			onclick={onUnpin}
		>
			<PinOff class="h-4 w-4" />
		</button>
	</div>
	<!-- The card is only a picture of itself here: a click must not leave the page. -->
	<div class="pointer-events-none" inert>{@render children()}</div>
</div>
