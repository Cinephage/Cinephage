import { getLibraryEntityService } from '#lib/server/library/LibraryEntityService.js';

/**
 * Where a music detail page's back button leads when the user did not come from
 * another detail page. A custom library is named; `name` is null for the
 * default one, which the page labels as Music.
 */
export async function musicBackTarget(libraryId: string | null | undefined) {
	const library = libraryId ? await getLibraryEntityService().getLibrary(libraryId) : null;
	if (!library || library.isDefault) return { name: null, href: '/library/music' };
	return { name: library.name, href: `/library/music?library=${encodeURIComponent(library.slug)}` };
}
