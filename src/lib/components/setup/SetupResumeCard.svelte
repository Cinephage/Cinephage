<script lang="ts">
	import { Wand2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { resolvePath } from '#lib/utils/routing.js';
</script>

<div class="card border border-primary/30 bg-primary/5">
	<div class="card-body flex-col gap-4 p-4 sm:flex-row sm:items-center">
		<Wand2 class="hidden h-8 w-8 shrink-0 text-primary sm:block" />
		<div class="flex-1">
			<h2 class="font-semibold">{m.setupAssistant_resume_title()}</h2>
			<p class="text-sm text-base-content/70">{m.setupAssistant_resume_text()}</p>
		</div>
		<a href={resolvePath('/setup/assistant')} class="btn btn-primary btn-sm">
			{m.setupAssistant_resume_button()}
		</a>
	</div>
</div>
