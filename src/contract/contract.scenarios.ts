import { isFailure } from '@/contract/contract.define.js'
import { operationKeyOf } from '@/contract/contract.document.js'
import type { Contract } from '@/contract/contract.types.js'

/**
 * Every scenario a person can validate in the Design, as the tag a test writes
 * in its title: `@console.getProfile:empty`. The operation is the audience and
 * the `operationId` the route is published under; the scenario is a key of its
 * `mocks`.
 *
 * Left out: a mock that is a `failure(...)` with a 5xx status. The real API
 * cannot be made to fail on purpose, so no test could reproduce it, and a tag
 * nobody can earn would be written on a test that proves something else. A
 * mock that is a function is kept whatever it answers: what it returns depends
 * on the request, so only a test can tell.
 *
 * Left out too: the guards' refusals `defineContract` added to a route
 * (`accessScenarios`). One guard answers them on every route, and
 * `diffContract` holds each route's access to the decorators it runs by.
 */
export function scenarioTags(contract: Contract): string[] {
	return contract.routes
		.flatMap((route) =>
			Object.entries(route.mocks)
				.filter(([scenario, mock]) => {
					const mockIsFailure = isFailure(mock)
					const isGuards = route.accessScenarios?.includes(scenario) === true

					return !isGuards && !(mockIsFailure && mock.statusCode >= 500)
				})
				.map(([scenario]) => `@${operationKeyOf(route)}:${scenario}`),
		)
		.sort()
}

/** A string, template or regular expression literal of a source. */
type Literal = {
	/** Offset just past its closing delimiter. */
	end: number
	kind: 'regex' | 'string' | 'template'
	/** A string's text, unquoted; a template's text outside its `${…}`. */
	text: string[]
}

type Masked = {
	/**
	 * The source, the same length, with its comments and the contents of its
	 * literals blanked: delimiters kept, so an offset in it is one in the source.
	 */
	code: string
	/** Every literal outside a comment, by the offset of its opening delimiter. */
	literals: Map<number, Literal>
}

/** After one of these, a `/` opens a regular expression rather than dividing. */
const REGEX_AFTER_CHARACTER = '(,=:[!&|?{};+-*%<>~^'
const REGEX_AFTER_WORD =
	/^(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/

/**
 * The source with comments, strings, templates and regular expressions
 * blanked, so `it(` is found only where it is code: a tag in a comment, in a
 * string that spells a test (`"it('@x:y', …)"`) or in a regular expression is
 * never read as a title. The title itself is then read from `literals`, at the
 * offset the call's first argument starts.
 *
 * `nestjs-server` ships without a parser, so this is a small one: a quoted
 * string never spans a line, a `${…}` is skipped whole (strings, templates and
 * comments inside it included), and a `/` is a regular expression after an
 * operator, an opening bracket or a keyword such as `return`.
 */
function mask(source: string): Masked {
	const out = source.split('')
	const literals = new Map<number, Literal>()
	/** The last character of code, and the word it ends, if any. */
	let last = ''
	let word = ''

	const blank = (from: number, to: number) => {
		for (let at = from; at < to; at += 1) {
			if (out[at] !== '\n') {
				out[at] = ' '
			}
		}
	}

	const commentEnd = (at: number): number => {
		if (source[at + 1] === '/') {
			const end = source.indexOf('\n', at)

			return end === -1 ? source.length : end
		}

		const end = source.indexOf('*/', at + 2)

		return end === -1 ? source.length : end + 2
	}

	const stringEnd = (start: number): number => {
		const quote = source[start]
		let at = start + 1

		while (at < source.length && source[at] !== quote && source[at] !== '\n') {
			at += source[at] === '\\' ? 2 : 1
		}

		return Math.min(at + 1, source.length)
	}

	const regexEnd = (start: number): number => {
		let at = start + 1
		let inClass = false

		while (at < source.length && source[at] !== '\n') {
			const character = source[at]

			if (character === '\\') {
				at += 2
				continue
			}

			if (character === '/' && !inClass) {
				at += 1

				let isFlag = /[a-z]/i.test(source[at] ?? '')

				while (isFlag) {
					at += 1
					isFlag = /[a-z]/i.test(source[at] ?? '')
				}

				return at
			}

			if (character === '[') {
				inClass = true
			} else if (character === ']') {
				inClass = false
			}

			at += 1
		}

		return at
	}

	/** Just past the `}` closing a `${` whose expression starts at `from`. */
	const expressionEnd = (from: number): number => {
		let depth = 0
		let at = from

		while (at < source.length) {
			const character = source[at]

			if (character === "'" || character === '"') {
				at = stringEnd(at)
			} else if (character === '`') {
				at = templateOf(at).end
			} else if (
				character === '/' &&
				(source[at + 1] === '/' || source[at + 1] === '*')
			) {
				at = commentEnd(at)
			} else {
				if (character === '{') {
					depth += 1
				} else if (character === '}') {
					if (depth === 0) {
						return at + 1
					}

					depth -= 1
				}

				at += 1
			}
		}

		return source.length
	}

	function templateOf(start: number): Literal {
		const text: string[] = []
		let piece = ''
		let at = start + 1

		while (at < source.length) {
			const character = source[at]

			if (character === '\\') {
				piece += source.slice(at, at + 2)
				at += 2
			} else if (character === '`') {
				text.push(piece)

				return {
					end: at + 1,
					kind: 'template',
					text,
				}
			} else if (character === '$' && source[at + 1] === '{') {
				text.push(piece)
				piece = ''
				at = expressionEnd(at + 2)
			} else {
				piece += character
				at += 1
			}
		}

		text.push(piece)

		return {
			end: source.length,
			kind: 'template',
			text,
		}
	}

	let at = 0

	while (at < source.length) {
		const character = source[at] ?? ''

		if (
			character === '/' &&
			(source[at + 1] === '/' || source[at + 1] === '*')
		) {
			const end = commentEnd(at)

			blank(at, end)
			at = end
			continue
		}

		const followsRegexCharacter = REGEX_AFTER_CHARACTER.includes(last)
		const followsRegexWord = REGEX_AFTER_WORD.test(word)
		const regex =
			character === '/' &&
			(last === '' || followsRegexCharacter || followsRegexWord)

		if (character === "'" || character === '"' || character === '`' || regex) {
			let literal: Literal

			if (character === '`') {
				literal = templateOf(at)
			} else if (regex) {
				const end = regexEnd(at)

				literal = {
					end,
					kind: 'regex',
					text: [
						source.slice(at, end),
					],
				}
			} else {
				const end = stringEnd(at)

				literal = {
					end,
					kind: 'string',
					text: [
						source.slice(at + 1, end - 1),
					],
				}
			}

			literals.set(at, literal)
			blank(at + 1, literal.kind === 'regex' ? literal.end : literal.end - 1)
			last = character
			word = ''
			at = literal.end
			continue
		}

		const isWhitespace = /\s/.test(character)

		if (!isWhitespace) {
			const previousIsWordCharacter = /[\w$]/.test(source[at - 1] ?? '')
			const lastIsWordCharacter = /[\w$]/.test(last)
			const joined = previousIsWordCharacter && lastIsWordCharacter
			const isWordCharacter = /[\w$]/.test(character)

			word = isWordCharacter ? (joined ? word : '') + character : ''
			last = character
		}

		at += 1
	}

	return {
		code: out.join(''),
		literals,
	}
}

/**
 * The index of the bracket that closes the one at `open` in masked code, or -1
 * when it never closes. A literal's contents are blank there, so a bracket in
 * a string is never counted.
 */
function closeOf(code: string, open: number): number {
	let depth = 0

	for (let at = open; at < code.length; at += 1) {
		const character = code[at] ?? ''
		const isOpening = '([{'.includes(character)
		const isClosing = ')]}'.includes(character)

		if (isOpening) {
			depth += 1
		} else if (isClosing) {
			depth -= 1

			if (depth === 0) {
				return at
			}
		}
	}

	return -1
}

/**
 * A test that never runs reproduces nothing, whatever its title says. A
 * `skipIf`/`runIf` runs only on a condition, and a condition is not a proof:
 * its tests never count, whatever the condition reads — but for one,
 * {@link isOutsideProduction}.
 */
const NOT_RUN = /\.\s*(?:fails|skip|skipIf|runIf|todo)\b/
const RUN_IF = /^\s*\.\s*runIf$/
const OUTSIDE_PRODUCTION = /^\(\s*outsideProduction\s*\(\s*\)\s*\)$/
/** With an `.only` anywhere in a file, its other tests do not run. */
const ONLY =
	/(?<![\w$.])(?:(?:describe|suite|it|test|smoke)(?:\s*\.\s*\w+)*\s*\.\s*only\b|f(?:describe|it)\s*\()/
const SUITE = /(?<![\w$.])(describe|xdescribe|suite)((?:\s*\.\s*\w+)*)\s*\(/g
/**
 * `it(`, `test(` and `smoke(` — the critical case of `@turystack/nestjs-testing/e2e`,
 * an `it` tagged for E2E Smoke — in code: the title is the literal the call
 * opens on.
 */
const TEST = /(?<![\w$.])(x?it|x?test|smoke)((?:\s*\.\s*\w+)*)\s*\(/g

/**
 * The parentheses of the call that takes the body, from the first call at
 * `open`: the last of a chain, as `describe.each([…])('…', () => {})` and
 * `describe.skipIf(c)('…', () => {})` take it in their second.
 */
function bodyOf(
	code: string,
	open: number,
): [
	number,
	number,
] {
	let start = open
	let close = closeOf(code, start)

	for (;;) {
		const chained = close === -1 ? null : /^\s*\(/.exec(code.slice(close + 1))

		if (!chained) {
			return [
				start,
				close,
			]
		}

		start = close + chained[0].length
		close = closeOf(code, start)
	}
}

/**
 * `smoke.runIf(outsideProduction())('…')`, and that condition alone: a critical
 * case that writes, kept out of the smoke run against production. It runs in
 * every pull request, which is where a scenario is proved.
 */
function isOutsideProduction(
	code: string,
	match: RegExpExecArray,
	open: number,
): boolean {
	const condition = code.slice(open, closeOf(code, open) + 1)

	return (
		match[1] === 'smoke' &&
		RUN_IF.test(match[2] ?? '') &&
		OUTSIDE_PRODUCTION.test(condition)
	)
}

/** The ranges of every suite that is skipped: nothing inside it runs. */
function skippedSuites(code: string): [
	number,
	number,
][] {
	return [
		...code.matchAll(SUITE),
	]
		.filter((match) => {
			const isExcluded = (match[1] ?? '').startsWith('x')
			const isNotRun = NOT_RUN.test(match[2] ?? '')

			return isExcluded || isNotRun
		})
		.map((match) => bodyOf(code, (match.index ?? 0) + match[0].length - 1))
}

/**
 * The titles of the tests of one source that run. A file with an `.only`
 * gives none. A test called in a chain (`it.each([…])('…')`,
 * `it.skipIf(c)('…')`) is not read, but for {@link isOutsideProduction}, and neither is a title that is not a
 * literal; a template's `${…}` is left out of its title, so only what the
 * title always says is read.
 */
function titlesThatRun(source: string): string[] {
	const { code, literals } = mask(source)

	const hasOnly = ONLY.test(code)

	if (hasOnly) {
		return []
	}

	const skipped = skippedSuites(code)

	return [
		...code.matchAll(TEST),
	].flatMap((match) => {
		const at = match.index ?? 0
		const open = at + match[0].length - 1
		const [body] = bodyOf(code, open)
		const isCriticalWrite = isOutsideProduction(code, match, open)
		const call = isCriticalWrite ? body : open
		const lead = /^\s*/.exec(code.slice(call + 1))?.[0].length ?? 0
		const title = literals.get(call + 1 + lead)
		const isExcluded = (match[1] ?? '').startsWith('x')
		const isNotRun = !isCriticalWrite && NOT_RUN.test(match[2] ?? '')
		const isInSkippedSuite = skipped.some(
			([start, close]) => at > start && (close === -1 || at < close),
		)
		const runs =
			body === call &&
			title !== undefined &&
			title.kind !== 'regex' &&
			!isExcluded &&
			!isNotRun &&
			!isInSkippedSuite

		return runs && title
			? [
					title.text.join(' '),
				]
			: []
	})
}

const escaped = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
/**
 * A tag starts the title or follows a space, a bracket or a quote, and ends
 * where a key could not go on: `x@get_console_profile:empty` and
 * `@get_console_profile:empty.extra` are not it.
 */
const BEFORE_TAG = '(?<![^\\s(\\[\'"`])'
const AFTER_TAG = '(?![\\w:.-])'

/**
 * The scenarios no test reproduces against the real API: the tags of
 * {@link scenarioTags} that appear in the title of no test of `sources`. Empty
 * is the only passing answer, and it is what lets a screen validated in the
 * Design, state by state, be trusted on the real API.
 *
 * A tag counts only in the literal title of an `it(…)`, a `test(…)` or a `smoke(…)` that
 * runs — never in a comment, a body, a skipped or `todo` test, or a test of a
 * skipped `describe` — the convention `@denial-visible` follows. A title built
 * by `it.each` is not read: write the tag on a test of its own. A test or a
 * suite under `skipIf`/`runIf` never counts, whatever its condition: a test
 * that runs only on a condition proved nothing on the run that skipped it. The
 * one exception is `smoke.runIf(outsideProduction())('…')`, written exactly so:
 * a critical case that writes, which every pull request still runs. A
 * file with an `.only` (or an `fit`/`fdescribe`) counts for nothing, since
 * its other tests do not run. `it(` is read only where it is code, never
 * inside a string, a template or a regular expression; a tag is a whole word
 * of the title — `x@get_console_profile:empty` and
 * `@get_console_profile:empty.extra` are not `@get_console_profile:empty`.
 *
 * Left to the Certifier, who reads the e2e files: a test under `if (false)`,
 * one inside a function nobody calls, an `it` the file shadows with its own,
 * and a test that calls `ctx.skip()` — telling those apart takes running the
 * file, and this is a reading of its text.
 *
 * The sources are the e2e files' text, read by the caller (`readFileSync`): a
 * tag only says a test claims the scenario, so the test it is written on has
 * to really produce the mock's status and code.
 *
 * `unreproducible` names, with the reason, a scenario only a third party can
 * produce — a social sign-in succeeds when the provider signed the ID token,
 * and an e2e test holds no provider's key and mocks nothing. Each one is a
 * scenario nobody proved, so it is kept honest: one the contract does not
 * declare, or one a test does reproduce, is reported like an uncovered one.
 *
 * @throws on a contract with no routes: comparing nothing proves nothing; and
 * on an exemption with no reason.
 */
export function uncoveredScenarios(
	contract: Contract,
	sources: readonly string[],
	unreproducible: Readonly<Record<string, string>> = {},
): string[] {
	if (contract.routes.length === 0) {
		throw new Error(
			`[contract] ${contract.title} declares no routes, so there is no scenario to reproduce`,
		)
	}

	for (const [tag, reason] of Object.entries(unreproducible)) {
		const trimmedReason = reason.trim()

		if (trimmedReason === '') {
			throw new Error(
				`[contract] ${tag} is exempted with no reason: say why no test can reproduce it`,
			)
		}
	}

	const titles = sources.flatMap(titlesThatRun)
	const tags = scenarioTags(contract)
	const reproduced = (tag: string) => {
		const written = new RegExp(`${BEFORE_TAG}${escaped(tag)}${AFTER_TAG}`)

		return titles.some((title) => written.test(title))
	}

	return [
		...tags.filter((tag) => {
			const isExempted = Object.hasOwn(unreproducible, tag)

			if (isExempted) {
				return false
			}

			const isReproduced = reproduced(tag)

			return !isReproduced
		}),
		...Object.keys(unreproducible)
			.filter((tag) => !tags.includes(tag))
			.map(
				(tag) =>
					`${tag} is exempted and the contract declares no such scenario`,
			),
		...Object.keys(unreproducible)
			.filter((tag) => {
				const isDeclared = tags.includes(tag)

				if (!isDeclared) {
					return false
				}

				const isReproduced = reproduced(tag)

				return isReproduced
			})
			.map(
				(tag) =>
					`${tag} is exempted and a test reproduces it: drop the exemption`,
			),
	]
}
