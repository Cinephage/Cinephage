<script lang="ts">
	/**
	 * "Acquire via" for music grabs, the same choice the movie/TV search modal
	 * offers. Hidden, and left on the torrent client, when no debrid client is usable.
	 */
	import { withBase } from '#lib/paths.js';
	import * as m from '#lib/paraglide/messages.js';

	interface Props {
		open: boolean;
		value: 'torrent' | 'debrid';
	}

	let { open, value = $bindable() }: Props = $props();

	const DEBRID = new Set(['realdebrid', 'torbox', 'debridlink', 'alldebrid', 'premiumize']);
	let available = $state(false);

	$effect(() => {
		if (!open) return;
		void Promise.all([
			fetch(withBase('/api/download-clients')).then((response) => response.json()),
			fetch(withBase('/api/settings/acquisition')).then((response) => response.json())
		])
			.then(
				([clients, settings]: [
					Array<{
						implementation: string;
						enabled: boolean;
						hasApiToken: boolean;
						allowMusic?: boolean;
					}>,
					{ defaultAcquisitionProtocol: 'torrent' | 'debrid' }
				]) => {
					available = clients.some(
						(client) =>
							DEBRID.has(client.implementation) &&
							client.enabled &&
							client.hasApiToken &&
							client.allowMusic !== false
					);
					value = available ? settings.defaultAcquisitionProtocol : 'torrent';
				}
			)
			.catch(() => {
				available = false;
				value = 'torrent';
			});
	});
</script>

{#if available}
	<div class="mb-2 flex items-center gap-2">
		<label class="text-sm" for="musicAcquisitionProtocol">{m.acquisition_acquireVia()}</label>
		<select id="musicAcquisitionProtocol" class="select-bordered select select-xs" bind:value>
			<option value="torrent">{m.acquisition_torrentClient()}</option>
			<option value="debrid">{m.acquisition_debrid()}</option>
		</select>
	</div>
{/if}
