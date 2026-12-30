import type { KindId } from '#lib/media-kinds/registry.js';
import type { MatchOp } from './ops.js';

/**
 * The filter vocabulary, shared by every media kind.
 *
 * A facet is one filter: what it is called, which control renders it, which
 * kinds understand it, and how its value moves in and out of the URL. The
 * Discover panel renders facets; it never learns a provider's parameter names.
 */

/** The control a facet renders as. Closed on purpose: a new control is a
 *  deliberate addition to FacetField, never a per-kind branch. */
export type FacetControl =
	'single' | 'multi' | 'logo-multi' | 'range' | 'slider' | 'keywords' | 'preset';

export type FacetGroupId = 'sort' | 'content' | 'release' | 'availability';

/** A facet's value, normalised out of the URL. */
export type FacetValue =
	| { kind: 'scalar'; value: string }
	/**
	 * `op` is how the ids combine: any-of or all-of. It is optional here
	 * because a facet declaration owns the default; a value that came out of
	 * the URL always carries it, so a read/write round trip cannot flip an
	 * OR selection into an AND one.
	 */
	| { kind: 'ids'; ids: string[]; op?: MatchOp }
	| { kind: 'range'; min: string; max: string }
	| { kind: 'number'; value: string }
	| { kind: 'keywords'; include: string[]; exclude: string[] };

export interface FacetOption {
	id: string;
	label: string;
	title?: string;
	logoPath?: string | null;
}

export interface FacetRange {
	min: number;
	max: number;
	step: number;
	placeholderMin?: string;
	placeholderMax?: string;
}

/** Which readings a list facet offers, and the one a fresh selection takes. */
export interface FacetOps {
	default: MatchOp;
	choices: readonly MatchOp[];
}

/** One facet as the client renders it: label and options resolved, value attached. */
export interface FacetView {
	id: string;
	label: string;
	control: FacetControl;
	options: FacetOption[];
	range?: FacetRange;
	searchable?: boolean;
	placeholder?: string;
	/**
	 * How a multi-value facet combines its ids, when its declaration offers a
	 * choice. Absent for facets that are not lists or that have one reading.
	 */
	ops?: FacetOps;
	/** Shown when the facet applies to only some of the kinds a tab serves. */
	hint?: string;
	/** Message key for the active-filter badge, when the facet has bespoke wording. */
	badgeKey?: string;
	/**
	 * The value the server applies when the URL names none (an instance-level
	 * default). Clearing such a facet must write its clear marker, or the
	 * default would quietly come back.
	 */
	instanceDefault?: string;
	value: FacetValue | null;
}

export interface FacetGroupView {
	id: FacetGroupId;
	/** Empty for the sort group, which carries no heading of its own. */
	label: string;
	facets: FacetView[];
}

/** Selected values, keyed by facet id. */
export type FacetSelection = Record<string, FacetValue>;

/** The minimal read surface a codec needs - URLSearchParams or SvelteKit's read-only view. */
export interface QueryReader {
	get(name: string): string | null;
}

/** How a facet reads and writes its own URL parameters. */
export interface FacetCodec {
	read(params: QueryReader): FacetValue | null;
	write(params: URLSearchParams, value: FacetValue | null): void;
	/**
	 * An explicit "no filter" marker, for facets the server can default when
	 * the URL is silent. `write(null)` never writes it; only a deliberate
	 * override does, through `writeSelection`'s `cleared` set.
	 */
	clearMarker?: {
		has(params: QueryReader): boolean;
		set(params: URLSearchParams): void;
	};
}

/** The static declaration of one facet. Client-safe: no server imports. */
export interface FacetDef {
	id: string;
	group: FacetGroupId;
	control: FacetControl;
	/** The kinds whose panel offers this facet. */
	kinds: readonly KindId[];
	/** Leaves out the "Movies only" / "TV only" hint on the All tab. */
	hideKindHint?: boolean;
	/** A value that is the facet's resting state and never counts as active. */
	defaultValue?: string;
	/** How a list facet combines its ids, and which readings it offers. */
	ops?: FacetOps;
	codec: FacetCodec;
}
