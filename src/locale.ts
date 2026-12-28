/** Header a client names the content locale with — wins over `Accept-Language`. */
export const LOCALE_HEADER = 'x-locale'

/** The one spelling locales are compared in: trimmed, lower case, `-` between subtags (`pt_BR` → `pt-br`). */
export function normalizeLocale(tag: string): string {
	return tag.trim().replaceAll('_', '-').toLowerCase()
}

const LOCALE = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/

const QUALITY = /^q=(0(\.\d{0,3})?|1(\.0{0,3})?)$/i

/**
 * The tags of an `Accept-Language` header, best first (RFC 9110 §12.5.4):
 * sorted by `q`, ties in header order; `q=0`, `*` and an unreadable weight
 * are dropped.
 */
export function parseAcceptLanguage(header: string | undefined): string[] {
	if (!header) {
		return []
	}

	const entries: {
		order: number
		quality: number
		tag: string
	}[] = []

	for (const [order, part] of header.split(',').entries()) {
		const [rawTag = '', ...params] = part.split(';')
		const tag = rawTag.trim()

		if (tag === '' || tag === '*') {
			continue
		}

		const weights = params
			.map((value) => value.trim())
			.filter((param) => /^q\s*=/i.test(param))
		const valid =
			weights.length === 0 ||
			(weights.length === 1 && QUALITY.test(weights[0] ?? ''))
		const quality = weights.length === 1 ? Number(weights[0]?.slice(2)) : 1

		if (valid && quality > 0) {
			entries.push({
				order,
				quality,
				tag,
			})
		}
	}

	return entries
		.sort(
			(left, right) => right.quality - left.quality || left.order - right.order,
		)
		.map((entry) => entry.tag)
}

/**
 * The supported locale a tag maps to: the same tag (`pt-BR` → `pt-br`), the
 * tag with subtags dropped (`en-GB` → `en`), or another region of the same
 * language (`pt-PT` → `pt-br`). `undefined` when nothing matches.
 */
export function matchLocale(
	candidate: string,
	supported: readonly string[],
): string | undefined {
	const wanted = normalizeLocale(candidate)

	if (!LOCALE.test(wanted)) {
		return undefined
	}

	const subtags = wanted.split('-')

	for (let length = subtags.length; length > 0; length -= 1) {
		const tag = subtags.slice(0, length).join('-')

		if (supported.includes(tag)) {
			return tag
		}
	}

	const language = subtags[0]

	return supported.find((tag) => tag.split('-')[0] === language)
}

/** What a request asked for, read against the app's locales. */
export type RequestLocale =
	| {
			/** What `x-locale` named, matched to a supported locale. */
			locale?: string
			/**
			 * The best `Accept-Language` match — the last resort, after
			 * `x-locale` and the signed-in person's locale.
			 */
			accepted?: string
	  }
	| {
			/** The `x-locale` value no supported locale matches. */
			refused: string
	  }

/**
 * What the request says about its content locale: `x-locale` when sent —
 * refused when it matches none of `supported`, since a client naming a
 * language expects it — and the best `Accept-Language` match, kept apart:
 * the signed-in person's locale ranks between the two (`currentLocale()`).
 */
export function resolveRequestLocale(
	headers: Record<string, string | string[] | undefined>,
	supported: readonly string[],
): RequestLocale {
	const first = (value: string | string[] | undefined) =>
		Array.isArray(value) ? value[0] : value
	const explicit = first(headers[LOCALE_HEADER])

	let locale: string | undefined

	if (explicit !== undefined && explicit.trim() !== '') {
		locale = matchLocale(explicit, supported)

		if (!locale) {
			return {
				refused: explicit,
			}
		}
	}

	let accepted: string | undefined

	for (const candidate of parseAcceptLanguage(
		first(headers['accept-language']),
	)) {
		accepted = matchLocale(candidate, supported)

		if (accepted) {
			break
		}
	}

	return {
		...(locale && {
			locale,
		}),
		...(accepted && {
			accepted,
		}),
	}
}

/**
 * The app's locales, checked once at boot: each normalized, well formed and
 * listed once — they are compared on every request and become column names
 * downstream.
 */
export function checkLocales(locales: readonly string[]): string[] {
	const normalized = locales.map(normalizeLocale)

	for (const [index, locale] of normalized.entries()) {
		if (!LOCALE.test(locale)) {
			throw new Error(
				`[Server] locales[${index}] is "${locales[index]}", which is not a locale tag (pt-br, en, zh-hant)`,
			)
		}
	}

	if (new Set(normalized).size !== normalized.length) {
		throw new Error(
			`[Server] locales repeats a locale: ${normalized.join(', ')}`,
		)
	}

	return normalized
}
