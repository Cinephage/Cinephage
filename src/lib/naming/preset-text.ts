import * as m from '#lib/paraglide/messages.js';

type PresetKind = 'server' | 'style' | 'detail';

/** The setup presets come from the server in English; their ids choose the text. */
const TEXTS: Record<string, () => { name: string; description: string }> = {
	'server:plex': () => ({ name: 'Plex', description: m.naming_preset_server_plex_desc() }),
	'server:jellyfin': () => ({
		name: 'Jellyfin',
		description: m.naming_preset_server_jellyfin_desc()
	}),
	'server:emby': () => ({ name: 'Emby', description: m.naming_preset_server_emby_desc() }),
	'server:kodi': () => ({ name: 'Kodi', description: m.naming_preset_server_kodi_desc() }),
	'server:generic': () => ({
		name: m.naming_preset_server_generic(),
		description: m.naming_preset_server_generic_desc()
	}),
	'style:recommended': () => ({
		name: m.naming_preset_style_recommended(),
		description: m.naming_preset_style_recommended_desc()
	}),
	'style:compact': () => ({
		name: m.naming_preset_style_compact(),
		description: m.naming_preset_style_compact_desc()
	}),
	'style:scene': () => ({
		name: m.naming_preset_style_scene(),
		description: m.naming_preset_style_scene_desc()
	}),
	'style:original-release': () => ({
		name: m.naming_preset_style_original_release(),
		description: m.naming_preset_style_original_release_desc()
	}),
	'style:anime-focused': () => ({
		name: m.naming_preset_style_anime_focused(),
		description: m.naming_preset_style_anime_focused_desc()
	}),
	'detail:minimal': () => ({
		name: m.naming_preset_detail_minimal(),
		description: m.naming_preset_detail_minimal_desc()
	}),
	'detail:balanced': () => ({
		name: m.naming_preset_detail_balanced(),
		description: m.naming_preset_detail_balanced_desc()
	})
};

export function namingPresetText(
	kind: PresetKind,
	preset: { id: string; name: string; description: string } | undefined
): { name: string; description: string } {
	if (!preset) return { name: '', description: '' };
	return TEXTS[`${kind}:${preset.id}`]?.() ?? preset;
}
