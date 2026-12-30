<script lang="ts">
	import BlocklistTabs from '#lib/components/blocklist/BlocklistTabs.svelte';
	import { X, ShieldAlert } from '@lucide/svelte';
	import { updateBlockedExtensions } from '#lib/api/settings.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import * as m from '#lib/paraglide/messages.js';

	let { data } = $props();

	let extensions = $state<string[]>([]);
	let inputValue = $state('');
	let saving = $state(false);

	$effect(() => {
		extensions = [...data.extensions];
	});

	function normalizeExt(raw: string): string {
		const trimmed = raw.trim().toLowerCase();
		return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
	}

	function addExtension() {
		if (!inputValue.trim()) return;
		const ext = normalizeExt(inputValue);
		if (ext.length < 2 || ext.length > 10) {
			toasts.error(m.blocklist_ext_length());
			return;
		}
		if (!extensions.includes(ext)) {
			extensions = [...extensions, ext];
		}
		inputValue = '';
	}

	function removeExtension(ext: string) {
		extensions = extensions.filter((e) => e !== ext);
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter') {
			e.preventDefault();
			addExtension();
		}
	}

	async function handleSave() {
		saving = true;
		try {
			await updateBlockedExtensions({ extensions });
			toasts.success(m.blocklist_ext_saved());
		} catch {
			toasts.error(m.blocklist_ext_saveFailed());
		} finally {
			saving = false;
		}
	}
</script>

<svelte:head>
	<title>{m.nav_blockedExtensions()}</title>
</svelte:head>

<SettingsPage title={m.blocklist_ext_title()} subtitle={m.blocklist_ext_subtitle()}>
	<BlocklistTabs />
	{#snippet actions()}
		<button class="btn btn-primary btn-sm" onclick={handleSave} disabled={saving}>
			{saving ? m.common_saving() : m.action_save()}
		</button>
	{/snippet}

	<div class="alert alert-warning">
		<ShieldAlert class="h-5 w-5 shrink-0" />
		<div>
			<p class="font-medium">{m.blocklist_ext_dangerous()}</p>
			<p class="text-sm opacity-80">
				{m.blocklist_ext_dangerousDesc({
					extensions: '.exe .bat .cmd .sh .vbs .ps1 .scr .lnk .arj .lzh .zipx'
				})}
			</p>
		</div>
	</div>

	<div class="card border border-base-300 bg-base-200">
		<div class="card-body gap-4">
			<div>
				<h2 class="card-title text-base">{m.blocklist_ext_global()}</h2>
				<p class="mt-0.5 text-sm text-base-content/60">
					{m.blocklist_ext_globalDesc({ first: '.avi', second: '.ts' })}
				</p>
			</div>

			{#if extensions.length > 0}
				<div class="flex flex-wrap gap-2">
					{#each extensions as ext (ext)}
						<span class="badge gap-1.5 badge-outline font-mono text-sm">
							{ext}
							<button
								onclick={() => removeExtension(ext)}
								aria-label="{m.action_remove()} {ext}"
								class="hover:text-error"
							>
								<X class="h-3 w-3" />
							</button>
						</span>
					{/each}
				</div>
			{:else}
				<p class="text-sm text-base-content/60 italic">{m.blocklist_ext_none()}</p>
			{/if}

			<div class="flex gap-2">
				<input
					type="text"
					bind:value={inputValue}
					onkeydown={handleKeydown}
					placeholder=".avi"
					class="input-bordered input w-32 font-mono input-sm"
					maxlength="10"
				/>
				<button class="btn btn-outline btn-sm" onclick={addExtension} disabled={!inputValue.trim()}>
					{m.action_add()}
				</button>
			</div>
		</div>
	</div>
</SettingsPage>
