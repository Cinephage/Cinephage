<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import type { InstallCountPayload } from '#lib/shared/install-count.js';

	let { payload }: { payload: InstallCountPayload } = $props();
</script>

<div>
	<p class="text-sm font-medium">{m.installCount_payloadLabel()}</p>
	<pre
		class="mt-1 rounded-lg bg-base-300 p-3 text-xs break-words whitespace-pre-wrap">{JSON.stringify(
			payload,
			null,
			2
		)}</pre>
</div>
