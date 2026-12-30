import { withBase } from '#lib/paths.js';

/** The colour of a poster, as an OKLCH hue and how colourful it is (0 to 1). */
export interface FilmColor {
	hue: number;
	strength: number;
}

const BUCKETS = 24;
/** OKLab chroma under which a pixel counts as grey. */
const GREY = 0.035;
/** Average chroma of a picture as colourful as the tint ever gets. */
const VIVID = 0.12;

const linear = (value: number) => {
	const c = value / 255;
	return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

/** The `a` and `b` axes of OKLab for an sRGB pixel. */
function colorAxes(red: number, green: number, blue: number): [number, number] {
	const r = linear(red);
	const g = linear(green);
	const b = linear(blue);
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	return [
		1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
		0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
	];
}

/**
 * The hue most of the coloured pixels share. Null for a black and white poster,
 * which keeps the colours of the theme. Expects RGBA bytes, as a canvas gives them.
 */
export function pickFilmColor(pixels: ArrayLike<number>): FilmColor | null {
	const buckets = Array.from({ length: BUCKETS }, () => ({ a: 0, b: 0, chroma: 0 }));
	let count = 0;
	for (let i = 0; i + 3 < pixels.length; i += 4) {
		count++;
		const [a, b] = colorAxes(pixels[i], pixels[i + 1], pixels[i + 2]);
		const chroma = Math.hypot(a, b);
		if (chroma < GREY) continue;
		const turn = (Math.atan2(b, a) / (2 * Math.PI) + 1) % 1;
		const bucket = buckets[Math.floor(turn * BUCKETS) % BUCKETS];
		bucket.a += a;
		bucket.b += b;
		bucket.chroma += chroma;
	}
	// A hue often straddles two buckets, so each is weighed with its neighbours.
	const groups = buckets.map((bucket, i) => {
		const near = [buckets[(i + BUCKETS - 1) % BUCKETS], bucket, buckets[(i + 1) % BUCKETS]];
		const sum = (key: 'a' | 'b' | 'chroma') => near.reduce((total, one) => total + one[key], 0);
		return { a: sum('a'), b: sum('b'), chroma: sum('chroma') };
	});
	const best = groups.reduce((top, group) => (group.chroma > top.chroma ? group : top));
	const strength = Math.min(1, best.chroma / Math.max(1, count) / VIVID);
	if (strength < 0.04) return null;
	const hue = ((Math.atan2(best.b, best.a) * 180) / Math.PI + 360) % 360;
	return { hue: Math.round(hue), strength: Math.round(strength * 100) / 100 };
}

const cache = new Map<string, Promise<FilmColor | null>>();

async function read(url: string): Promise<FilmColor | null> {
	try {
		const image = new Image();
		image.src = url;
		await image.decode();
		const canvas = document.createElement('canvas');
		canvas.width = 24;
		canvas.height = 36;
		const context = canvas.getContext('2d', { willReadFrequently: true });
		if (!context) return null;
		context.drawImage(image, 0, 0, canvas.width, canvas.height);
		return pickFilmColor(context.getImageData(0, 0, canvas.width, canvas.height).data);
	} catch {
		// No picture, or a browser that does not let a page read its pixels.
		return null;
	}
}

/** The colour of a picture Cinephage serves itself (the pixels of another site cannot be read). */
export function filmColor(url: string): Promise<FilmColor | null> {
	let color = cache.get(url);
	if (!color) {
		color = read(url);
		cache.set(url, color);
	}
	return color;
}

/** TMDB pictures go through the image cache of the server. */
export const tmdbPicture = (path: string, size: string) =>
	withBase(`/api/images/tmdb/${size}${path}`);
