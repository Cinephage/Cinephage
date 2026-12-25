<script lang="ts">
	import { untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { Loader2, Send } from '@lucide/svelte';
	import { FormCheckbox, FormInput, FormSelect } from '#lib/components/ui/form/index.js';
	import { ModalFooter, ModalHeader, ModalWrapper } from '#lib/components/ui/modal/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import * as m from '#lib/paraglide/messages.js';
	import type {
		NotificationConnection,
		NotificationConnectionApi,
		NotificationProvider,
		NotificationTestResult
	} from '#lib/api/notifications.js';
	import { eventLabel, msg } from './labels.js';

	interface Props {
		open: boolean;
		/** The connection to edit; null adds one. */
		connection: NotificationConnection | null;
		providers: NotificationProvider[];
		events: string[];
		/** Whose connections these are: the instance's, or the signed-in user's. */
		api: NotificationConnectionApi;
		eventsHelp: string;
		onClose: () => void;
		onSaved: () => void | Promise<void>;
	}

	let { open, connection, providers, events, api, eventsHelp, onClose, onSaved }: Props = $props();

	interface Draft {
		id: string | null;
		name: string;
		provider: string;
		enabled: boolean;
		events: string[];
		config: Record<string, unknown>;
	}

	function defaultConfig(provider: NotificationProvider | undefined): Record<string, unknown> {
		const config: Record<string, unknown> = {};
		for (const field of provider?.fields ?? []) {
			if (field.type === 'boolean') config[field.key] = Boolean(field.default);
			else if (field.default !== undefined) config[field.key] = field.default;
			else config[field.key] = '';
		}
		return config;
	}

	function emptyDraft(): Draft {
		const provider = providers[0];
		return {
			id: null,
			name: '',
			provider: provider?.id ?? '',
			enabled: true,
			events: ['*'],
			config: defaultConfig(provider)
		};
	}

	function draftOf(source: NotificationConnection): Draft {
		return {
			id: source.id,
			name: source.name,
			provider: source.provider,
			enabled: source.enabled,
			events: [...source.events],
			config: {
				...defaultConfig(providers.find((provider) => provider.id === source.provider)),
				...source.config
			}
		};
	}

	let form = $state<Draft>(untrack(emptyDraft));
	let saving = $state(false);
	let saveError = $state<string | null>(null);
	let testingDraft = $state(false);
	let draftTest = $state<NotificationTestResult | null>(null);
	let fieldErrors = $state<Record<string, string>>({});

	$effect(() => {
		if (!open) return;
		untrack(() => {
			form = connection ? draftOf(connection) : emptyDraft();
			saveError = null;
			draftTest = null;
			fieldErrors = {};
		});
	});

	const activeProvider = $derived(
		providers.find((provider) => provider.id === form.provider) ?? providers[0]
	);
	const allEventsSelected = $derived(form.events.includes('*'));

	function changeProvider(providerId: string) {
		form.provider = providerId;
		form.config = defaultConfig(providers.find((provider) => provider.id === providerId));
	}

	function toggleAllEvents(checked: boolean) {
		// Unchecking the master clears the selection rather than leaving every
		// box ticked: "All events" is a selection, so turning it off must not
		// silently save the wildcard anyway.
		form.events = checked ? ['*'] : [];
	}

	function toggleEvent(event: string, checked: boolean) {
		const current = new SvelteSet(form.events.filter((entry) => entry !== '*'));
		if (checked) current.add(event);
		else current.delete(event);
		form.events = [...current];
	}

	function validateDraft(): boolean {
		const errors: Record<string, string> = {};
		if (!form.name.trim()) errors.name = m.notifications_nameRequired();
		if (form.events.length === 0) errors.events = m.notifications_eventsRequired();
		for (const field of activeProvider?.fields ?? []) {
			const value = String(form.config[field.key] ?? '').trim();
			// A stored secret is never round-tripped, so a blank secret field on
			// an existing connection is "keep the current one", not "missing".
			const storedSecret = field.secret === true && form.id !== null;
			if (field.required && !value && !storedSecret) {
				errors[field.key] = m.notifications_fieldRequired();
			}
			if (field.type === 'url' && value && !/^https?:\/\/[^\s/]+/i.test(value)) {
				errors[field.key] = m.notifications_urlInvalid();
			}
		}
		fieldErrors = errors;
		return Object.keys(errors).length === 0;
	}

	/** Tests the draft config, before it is saved. */
	async function runDraftTest() {
		if (!validateDraft()) return;
		testingDraft = true;
		draftTest = null;
		try {
			const result = await api.testDraft({
				provider: form.provider,
				connectionId: form.id ?? undefined,
				config: form.config
			});
			draftTest = result;
			if (result.ok) toasts.success(m.notifications_testSuccess({ name: form.name }));
			else toasts.error(result.error ?? m.notifications_testFailed({ name: form.name }));
		} catch (error) {
			draftTest = { ok: false, error: error instanceof Error ? error.message : String(error) };
		} finally {
			testingDraft = false;
		}
	}

	async function save() {
		saveError = null;
		if (!validateDraft()) {
			saveError = m.notifications_errorRequiredFields();
			return;
		}
		saving = true;
		const payload = {
			name: form.name.trim(),
			provider: form.provider,
			enabled: form.enabled,
			events: form.events,
			config: form.config
		};
		try {
			if (form.id) await api.update(form.id, payload);
			else await api.create(payload);
			toasts.success(m.notifications_saved());
			onClose();
			await onSaved();
		} catch (error) {
			saveError = error instanceof Error ? error.message : String(error);
		} finally {
			saving = false;
		}
	}
</script>

<ModalWrapper {open} {onClose} maxWidth="2xl">
	<ModalHeader
		title={form.id ? m.notifications_modalEditTitle() : m.notifications_modalAddTitle()}
		{onClose}
	/>

	<div class="space-y-4">
		<FormInput
			label={m.notifications_fieldName()}
			id="notification-name"
			value={form.name}
			placeholder={m.notifications_placeholderName()}
			required
			error={fieldErrors.name}
			onchange={(value) => (form.name = String(value))}
		/>

		<FormSelect
			label={m.notifications_fieldProvider()}
			id="notification-provider"
			value={form.provider}
			options={providers.map((provider) => ({ value: provider.id, label: provider.label }))}
			onchange={(value) => changeProvider(String(value))}
		/>

		<FormCheckbox
			label={m.notifications_fieldEnabled()}
			checked={form.enabled}
			variant="toggle"
			onchange={(checked) => (form.enabled = checked)}
		/>

		<div class="divider my-1 text-xs text-base-content/50 uppercase">
			{m.notifications_configSection()}
		</div>

		{#each activeProvider?.fields ?? [] as field (field.key)}
			{#if field.showWhenSet && !form.config[field.showWhenSet]}
				<!-- Hidden until the field it depends on is filled in. -->
			{:else if field.type === 'select'}
				<FormSelect
					label={msg(field.labelKey, field.key)}
					id={`notification-field-${field.key}`}
					value={String(form.config[field.key] ?? '')}
					options={(field.options ?? []).map((option) => ({
						value: option.value,
						label: msg(option.labelKey, option.value)
					}))}
					helpText={field.helpKey ? msg(field.helpKey) : undefined}
					required={field.required}
					error={fieldErrors[field.key]}
					onchange={(value) => (form.config[field.key] = String(value))}
				/>
			{:else if field.type === 'boolean'}
				<FormCheckbox
					label={msg(field.labelKey, field.key)}
					description={field.helpKey ? msg(field.helpKey) : undefined}
					checked={Boolean(form.config[field.key])}
					variant="toggle"
					onchange={(checked) => (form.config[field.key] = checked)}
				/>
			{:else}
				<FormInput
					label={msg(field.labelKey, field.key)}
					id={`notification-field-${field.key}`}
					type={field.type === 'password' ? 'password' : field.type === 'url' ? 'url' : 'text'}
					value={String(form.config[field.key] ?? '')}
					placeholder={field.placeholder}
					required={field.required}
					error={fieldErrors[field.key]}
					helpText={field.secret && form.id !== null
						? msg('notifications_help_secretBlankKeeps')
						: field.helpKey
							? msg(field.helpKey)
							: undefined}
					onchange={(value) => (form.config[field.key] = String(value))}
				/>
			{/if}
		{/each}

		<div class="divider my-1 text-xs text-base-content/50 uppercase">
			{m.notifications_fieldEvents()}
		</div>

		<FormCheckbox
			label={m.notifications_allEvents()}
			description={eventsHelp}
			checked={allEventsSelected}
			onchange={(checked) => toggleAllEvents(checked)}
		/>

		{#if fieldErrors.events}
			<p class="text-xs text-error">{fieldErrors.events}</p>
		{/if}

		<div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
			{#each events as event (event)}
				<FormCheckbox
					label={eventLabel(event)}
					checked={allEventsSelected || form.events.includes(event)}
					disabled={allEventsSelected}
					onchange={(checked) => toggleEvent(event, checked)}
				/>
			{/each}
		</div>

		{#if saveError}
			<div class="alert text-sm alert-error">{saveError}</div>
		{/if}

		{#if draftTest}
			<div class="alert text-sm {draftTest.ok ? 'alert-success' : 'alert-error'}">
				{draftTest.ok
					? m.notifications_testSuccess({ name: form.name || activeProvider?.label || '' })
					: (draftTest.error ?? m.notifications_deliveryFailed())}
			</div>
		{/if}

		<div class="flex flex-wrap items-center gap-3 pt-1">
			<button class="btn gap-1.5 btn-outline btn-sm" onclick={runDraftTest} disabled={testingDraft}>
				{#if testingDraft}
					<Loader2 class="h-4 w-4 animate-spin" />
				{:else}
					<Send class="h-4 w-4" />
				{/if}
				{m.notifications_actionSendTest()}
			</button>
			<span class="text-xs text-base-content/60">{m.notifications_helpDraftTest()}</span>
		</div>
	</div>

	<ModalFooter onCancel={onClose} onSave={save} {saving} />
</ModalWrapper>
