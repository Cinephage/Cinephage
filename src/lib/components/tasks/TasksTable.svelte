<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import type { UnifiedTask } from '#lib/server/tasks/UnifiedTaskRegistry.js';
	import type { TaskHistoryEntry } from '#lib/types/task.js';
	import { Clapperboard, Clock, Wrench, type LucideIcon } from '@lucide/svelte';
	import TaskTableRow from './TaskTableRow.svelte';
	import TaskCard from './TaskCard.svelte';
	import TaskHistoryModal from './TaskHistoryModal.svelte';

	interface Props {
		tasks: UnifiedTask[];
		taskHistory: Record<string, TaskHistoryEntry[]>;
		onRunTask: (taskId: string) => Promise<void>;
		onCancelTask?: (taskId: string) => Promise<void>;
		onToggleEnabled?: (taskId: string, enabled: boolean) => Promise<void>;
	}

	let { tasks, taskHistory, onRunTask, onCancelTask, onToggleEnabled }: Props = $props();

	type SectionKey = 'scheduled' | 'player' | 'maintenance';

	interface TaskSection {
		key: SectionKey;
		title: string;
		tasks: UnifiedTask[];
		icon: LucideIcon;
		accent: string;
		/** Scheduled rows carry interval/next-run columns; manual rows type/last-run. */
		scheduledColumns: boolean;
	}

	// Group tasks into their sections, in display order.
	const sections = $derived<TaskSection[]>([
		{
			key: 'scheduled',
			title: m.task_table_scheduledTasks(),
			tasks: tasks.filter((t) => t.category === 'scheduled'),
			icon: Clock,
			accent: 'text-primary',
			scheduledColumns: true
		},
		{
			key: 'player',
			title: m.task_table_mediaPlayerTasks(),
			tasks: tasks.filter((t) => t.category === 'player'),
			icon: Clapperboard,
			accent: 'text-accent',
			scheduledColumns: true
		},
		{
			key: 'maintenance',
			title: m.task_table_maintenanceTasks(),
			tasks: tasks.filter((t) => t.category === 'maintenance'),
			icon: Wrench,
			accent: 'text-secondary',
			scheduledColumns: false
		}
	]);

	let expanded = $state<Record<SectionKey, boolean>>({
		scheduled: true,
		player: true,
		maintenance: true
	});

	const failedCount = (list: UnifiedTask[]) =>
		list.filter((task) => taskHistory[task.id]?.[0]?.status === 'failed').length;

	// History modal state
	let selectedTask: UnifiedTask | null = $state(null);
	let showHistoryModal = $state(false);
	let now = $state(Date.now());

	$effect(() => {
		const interval = setInterval(() => {
			now = Date.now();
		}, 1000);
		return () => clearInterval(interval);
	});

	function openHistory(task: UnifiedTask) {
		selectedTask = task;
		showHistoryModal = true;
	}

	function closeHistory() {
		showHistoryModal = false;
		selectedTask = null;
	}
</script>

<div class="space-y-8">
	{#each sections as section (section.key)}
		{const Icon = $derived(section.icon)}
		{#if section.tasks.length > 0}
			<section>
				<button
					class="flex w-full cursor-pointer items-center justify-between border-b border-base-content/10 pb-3"
					aria-expanded={expanded[section.key]}
					onclick={() => (expanded[section.key] = !expanded[section.key])}
				>
					<div class="flex items-center gap-3">
						<Icon class="h-5 w-5 {section.accent}" aria-hidden="true" />
						<h2 class="text-lg font-semibold">{section.title}</h2>
						<span class="text-sm text-base-content/60">{section.tasks.length}</span>
						{#if failedCount(section.tasks) > 0}
							<span class="badge badge-sm badge-error">
								{failedCount(section.tasks)} · {m.task_row_failed()}
							</span>
						{/if}
					</div>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						width="20"
						height="20"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						stroke-linecap="round"
						stroke-linejoin="round"
						class="transition-transform {expanded[section.key] ? 'rotate-180' : ''}"
					>
						<polyline points="6 9 12 15 18 9" />
					</svg>
				</button>

				{#if expanded[section.key]}
					<div class="divide-y divide-base-content/10 md:hidden">
						{#each section.tasks as task (task.id)}
							<TaskCard
								{task}
								{now}
								history={taskHistory[task.id] ?? []}
								{onRunTask}
								{onCancelTask}
								{onToggleEnabled}
								onShowHistory={() => openHistory(task)}
							/>
						{/each}
					</div>
					<div class="hidden overflow-x-auto md:block">
						<table class="table w-full table-fixed">
							<thead>
								<tr>
									<th>{m.task_table_colTask()}</th>
									{#if section.scheduledColumns}
										<th class="w-20">{m.task_table_colInterval()}</th>
										<th class="w-28">{m.task_table_colLastRun()}</th>
										<th class="w-28">{m.task_table_colNextRun()}</th>
									{:else}
										<th class="w-20">{m.task_table_colType()}</th>
										<th class="w-28">{m.task_table_colLastRun()}</th>
									{/if}
									<th class="w-16">{m.task_table_colStatus()}</th>
									<th class="w-20"></th>
								</tr>
							</thead>
							<tbody>
								{#each section.tasks as task (task.id)}
									<TaskTableRow
										{task}
										{now}
										history={taskHistory[task.id] ?? []}
										{onRunTask}
										{onCancelTask}
										{onToggleEnabled}
										onShowHistory={() => openHistory(task)}
									/>
								{/each}
							</tbody>
						</table>
					</div>
				{/if}
			</section>
		{/if}
	{/each}

	<!-- Empty State -->
	{#if tasks.length === 0}
		<div class="card bg-base-200">
			<div class="card-body items-center py-12 text-center">
				<svg
					xmlns="http://www.w3.org/2000/svg"
					width="48"
					height="48"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="1.5"
					stroke-linecap="round"
					stroke-linejoin="round"
					class="mb-4 text-base-content/30"
				>
					<circle cx="12" cy="12" r="10" />
					<polyline points="12 6 12 12 16 14" />
				</svg>
				<h3 class="text-lg font-semibold">{m.task_table_noTasks()}</h3>
				<p class="text-base-content/60">{m.task_table_noTasksConfigured()}</p>
			</div>
		</div>
	{/if}
</div>

<!-- History Modal -->
{#if showHistoryModal && selectedTask}
	<TaskHistoryModal
		task={selectedTask}
		history={taskHistory[selectedTask.id] ?? []}
		onClose={closeHistory}
	/>
{/if}
