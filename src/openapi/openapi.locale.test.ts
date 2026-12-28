import { describe, expect, it } from 'vitest'

import {
	LOCALE_UNSUPPORTED_CODE,
	withLocaleHeader,
} from '@/openapi/openapi.locale.js'

// biome-ignore lint/suspicious/noExplicitAny: the document is plain JSON, read by path.
type Loose = any

const LOCALES = [
	'pt-br',
	'en',
]

function narrowed400(...codes: string[]) {
	return {
		content: {
			'application/json': {
				schema: {
					allOf: [
						{
							$ref: '#/components/schemas/Exception',
						},
						{
							properties: {
								code: {
									enum: codes,
									type: 'string',
								},
								...(codes.includes(LOCALE_UNSUPPORTED_CODE)
									? {
											locales: expect.objectContaining({
												type: 'array',
											}),
										}
									: {}),
							},
							required: [
								'code',
							],
						},
					],
				},
			},
		},
		description: 'Bad Request Error',
	}
}

describe('withLocaleHeader', () => {
	it('adds the optional header to every operation, enum the normalized locales', () => {
		const document: Loose = withLocaleHeader(
			{
				paths: {
					'/a': {
						get: {
							parameters: [
								{
									in: 'query',
									name: 'page',
								},
							],
							responses: {},
						},
						parameters: [],
						post: {
							responses: {},
						},
					},
				},
			},
			[
				'pt_BR',
				'EN',
			],
		)

		for (const method of [
			'get',
			'post',
		]) {
			const header = document.paths['/a'][method].parameters.at(-1)

			expect(header).toMatchObject({
				in: 'header',
				name: 'x-locale',
				required: false,
				schema: {
					enum: LOCALES,
					type: 'string',
				},
			})
		}

		expect(document.paths['/a'].get.parameters[0].name).toBe('page')
		expect(document.paths['/a'].parameters).toEqual([])
	})

	it('adds the code to a 400 narrowed by enum, once', () => {
		const document: Loose = {
			paths: {
				'/a': {
					get: {
						responses: {
							400: narrowed400('validation.invalid_payload'),
						},
					},
				},
			},
		}

		withLocaleHeader(withLocaleHeader(document, LOCALES), LOCALES)

		expect(
			document.paths['/a'].get.responses[400].content['application/json'].schema
				.allOf[1].properties.code.enum,
		).toEqual([
			'validation.invalid_payload',
			LOCALE_UNSUPPORTED_CODE,
		])
		expect(
			document.paths['/a'].get.parameters.filter(
				(parameter: Loose) => parameter.name === 'x-locale',
			),
		).toHaveLength(1)
	})

	it('writes the 400 an operation did not declare', () => {
		const document: Loose = withLocaleHeader(
			{
				paths: {
					'/a': {
						get: {
							responses: {
								200: {
									description: 'ok',
								},
							},
						},
					},
				},
			},
			LOCALES,
		)

		expect(document.paths['/a'].get.responses[400]).toEqual(
			narrowed400(LOCALE_UNSUPPORTED_CODE),
		)
		expect(document.paths['/a'].get.responses[200]).toEqual({
			description: 'ok',
		})
	})

	it('gives a free-code 400 an example of the refusal, keeping the one it had', () => {
		const document: Loose = withLocaleHeader(
			{
				paths: {
					'/a': {
						get: {
							responses: {
								400: {
									content: {
										'application/json': {
											example: {
												code: 'validation.invalid_payload',
											},
											schema: {
												$ref: '#/components/schemas/Exception',
											},
										},
									},
									description: 'Bad Request Error',
								},
							},
						},
					},
				},
			},
			LOCALES,
		)
		const json =
			document.paths['/a'].get.responses[400].content['application/json']

		expect(json.example).toBeUndefined()
		expect(Object.keys(json.examples)).toEqual([
			'example',
			LOCALE_UNSUPPORTED_CODE,
		])
		expect(json.examples[LOCALE_UNSUPPORTED_CODE].value.code).toBe(
			LOCALE_UNSUPPORTED_CODE,
		)
	})

	it('completes a 400 kept in components.responses once, where it is', () => {
		const document: Loose = withLocaleHeader(
			{
				components: {
					responses: {
						BadRequest: narrowed400('validation.invalid_payload'),
					},
				},
				paths: {
					'/a': {
						get: {
							responses: {
								400: {
									$ref: '#/components/responses/BadRequest',
								},
							},
						},
						post: {
							responses: {
								400: {
									$ref: '#/components/responses/BadRequest',
								},
							},
						},
					},
				},
			},
			LOCALES,
		)

		expect(
			document.components.responses.BadRequest.content['application/json']
				.schema.allOf[1].properties.code.enum,
		).toEqual([
			'validation.invalid_payload',
			LOCALE_UNSUPPORTED_CODE,
		])
		expect(document.paths['/a'].get.responses[400]).toEqual({
			$ref: '#/components/responses/BadRequest',
		})
	})

	it('leaves a header the operation already declares as it is', () => {
		const declared = {
			in: 'header',
			name: 'X-Locale',
			schema: {
				type: 'string',
			},
		}
		const document: Loose = withLocaleHeader(
			{
				paths: {
					'/a': {
						get: {
							parameters: [
								declared,
							],
							responses: {},
						},
					},
				},
			},
			LOCALES,
		)

		expect(document.paths['/a'].get.parameters).toEqual([
			declared,
		])
	})

	it('describes the refusal in a short text, with no error code', () => {
		const document: Loose = withLocaleHeader(
			{
				paths: {
					'/a': {
						get: {
							responses: {},
						},
					},
				},
			},
			LOCALES,
		)
		const [, narrowed] =
			document.paths['/a'].get.responses['400'].content['application/json']
				.schema.allOf
		const { description } = narrowed.properties.locales

		expect(description.length).toBeLessThanOrEqual(60)
		expect(description).not.toContain(LOCALE_UNSUPPORTED_CODE)
	})

	it('changes nothing without locales', () => {
		const document = {
			paths: {
				'/a': {
					get: {
						responses: {},
					},
				},
			},
		}

		expect(withLocaleHeader(document, undefined)).toEqual({
			paths: {
				'/a': {
					get: {
						responses: {},
					},
				},
			},
		})
		expect(withLocaleHeader(document, [])).toBe(document)
	})

	it('refuses a locale that is no tag, as the server does at boot', () => {
		expect(() =>
			withLocaleHeader(
				{
					paths: {},
				},
				[
					'portuguese!',
				],
			),
		).toThrow('not a locale tag')
	})
})
