/**
 * Which music library the landing page is showing. `?library=` carries a slug
 * (or id); 'all' spans every library.
 */
export interface ScopedLibrary {
	id: string;
	slug: string;
	isDefault: boolean;
}

/** With no parameter: the default library once custom ones exist, as Movies and TV do. */
export function defaultMusicScope(libraries: ScopedLibrary[]): string {
	const main = libraries.find((library) => library.isDefault) ?? libraries[0];
	return main && libraries.some((library) => !library.isDefault) ? main.id : 'all';
}

/** The library id to filter by, or 'all'. */
export function musicScopeFromParam(param: string | null, libraries: ScopedLibrary[]): string {
	if (param === 'all') return 'all';
	const match = libraries.find((library) => library.slug === param || library.id === param);
	return match?.id ?? defaultMusicScope(libraries);
}

/** The URL value for a scope; null when it is what no parameter already means. */
export function musicScopeParam(scope: string, libraries: ScopedLibrary[]): string | null {
	if (scope === defaultMusicScope(libraries)) return null;
	return libraries.find((library) => library.id === scope)?.slug ?? scope;
}
