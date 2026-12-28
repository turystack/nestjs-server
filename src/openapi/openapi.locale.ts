import { checkLocales, LOCALE_HEADER } from '@/locale.js'

import {
	ERROR_DESCRIPTIONS,
	EXCEPTION_SCHEMA_REF,
} from '@/openapi/openapi.errors.js'

/** What the server answers, 400, to an `x-locale` none of the app's locales matches. */
export const LOCALE_UNSUPPORTED_CODE = 'request.locale_unsupported'

/** What the refusal carries beside `code`: the languages to choose from. */
const LOCALES_FIELD = {
	description: 'Languages the API serves',
	items: {
		type: 'string',
	},
	type: 'array',
} as const

const METHODS = new Set([
	'delete',
	'get',
	'head',
	'options',
	'patch',
	'post',
	'put',
	'trace',
])

type Json = Record<string, unknown>

type Document = {
	components?: object
	paths?: object
}

/** The `x-locale` header parameter, its values the app's locales. */
function localeHeaderParameter(locales: readonly string[]): Json {
	return {
		description:
			'The language content is read, sorted and searched in. Wins over the signed-in person’s locale and `Accept-Language`; a value outside the list is answered 400 `request.locale_unsupported`.',
		in: 'header',
		name: LOCALE_HEADER,
		required: false,
		schema: {
			enum: [
				...locales,
			],
			type: 'string',
		},
	}
}

/** The 400 a route that declared none answers once `x-locale` is refused. */
function localeUnsupportedResponse(): Json {
	return {
		content: {
			'application/json': {
				schema: {
					allOf: [
						EXCEPTION_SCHEMA_REF,
						{
							properties: {
								code: {
									enum: [
										LOCALE_UNSUPPORTED_CODE,
									],
									type: 'string',
								},
								locales: LOCALES_FIELD,
							},
							required: [
								'code',
							],
						},
					],
				},
			},
		},
		description: ERROR_DESCRIPTIONS[400] ?? 'Bad Request Error',
	}
}

/**
 * Adds the code to a 400 already declared. A schema that narrows `code` to an
 * `enum` (the contract's) gets it in the list; one that leaves `code` free
 * (the `Exception` `$ref` `@Route` documents) already admits it, and its
 * examples gain one of it.
 */
function addLocaleUnsupported(response: Json): void {
	const content = response.content as Record<string, Json> | undefined
	const json = content?.['application/json']

	if (!json) {
		response.content = localeUnsupportedResponse().content

		return
	}

	const schema = json.schema as Json | undefined
	const branches = (schema?.allOf ?? []) as Json[]
	const narrowed = branches
		.map((branch) => branch.properties as Json | undefined)
		.find((properties) =>
			Array.isArray((properties?.code as Json | undefined)?.enum),
		)

	if (narrowed) {
		const codes = (narrowed.code as Json).enum as string[]

		narrowed.locales = LOCALES_FIELD
		const listed = codes.includes(LOCALE_UNSUPPORTED_CODE)

		if (!listed) {
			codes.push(LOCALE_UNSUPPORTED_CODE)
		}

		return
	}

	const example = {
		summary: LOCALE_UNSUPPORTED_CODE,
		value: {
			code: LOCALE_UNSUPPORTED_CODE,
			message: `The ${LOCALE_HEADER} header names a language this API does not serve.`,
			status_code: 400,
		},
	}
	const examples = (json.examples ?? {}) as Json

	if (json.example !== undefined) {
		examples.example = {
			value: json.example,
		}
		delete json.example
	}

	examples[LOCALE_UNSUPPORTED_CODE] = example
	json.examples = examples
}

/**
 * The document with the request language stated on every operation: the
 * optional `x-locale` header, its `enum` the app's locales, and the
 * `request.locale_unsupported` code in the operation's 400 — what the
 * correlation middleware enforces on every route once `locales` is set, so a
 * generated client types the header and the refusal. A 400 kept in
 * `components.responses` and `$ref`'d is completed there, once. Without
 * locales the document is returned as it was. The document is changed in
 * place and returned.
 */
export function withLocaleHeader<T extends Document>(
	document: T,
	locales: readonly string[] | undefined,
): T {
	if (!locales || locales.length === 0) {
		return document
	}

	const parameter = localeHeaderParameter(checkLocales(locales))
	const sharedResponses = ((document.components as Json | undefined)
		?.responses ?? {}) as Record<string, Json>
	const completed = new Set<Json>()

	for (const pathItem of Object.values(document.paths ?? {}) as Json[]) {
		for (const [method, value] of Object.entries(pathItem ?? {})) {
			const isOperation = METHODS.has(method) && typeof value === 'object'

			if (!isOperation || value === null) {
				continue
			}

			const operation = value as Json
			const parameters = (operation.parameters ?? []) as Json[]
			const declared = parameters.some(
				(existing) =>
					existing.in === 'header' &&
					String(existing.name).toLowerCase() === LOCALE_HEADER,
			)

			if (!declared) {
				operation.parameters = [
					...parameters,
					parameter,
				]
			}

			const responses = (operation.responses ?? {}) as Record<string, Json>
			const badRequest = responses['400']

			if (!badRequest) {
				operation.responses = {
					...responses,
					400: localeUnsupportedResponse(),
				}
				continue
			}

			const reference =
				typeof badRequest.$ref === 'string'
					? sharedResponses[badRequest.$ref.split('/').pop() ?? '']
					: undefined
			const target = reference ?? badRequest

			if (!completed.has(target)) {
				addLocaleUnsupported(target)
				completed.add(target)
			}
		}
	}

	return document
}
