import type { OpenAPIObject } from '@nestjs/swagger'
import { PrefixedIdSchema } from '@turystack/fields'
import { IdsSchema } from '@turystack/query-dsl'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import type { SchemaObject } from '@/openapi/openapi.types.js'
import {
	applyComponentRefs,
	cleanSchema,
	createOpenApiDocument,
	filterDocumentByPrefix,
	fingerprint,
	isNullableSchema,
	OPENAPI_VERSION,
	registerComponentSchema,
	toJsonSchema,
} from '@/openapi/openapi.utils.js'

function collectReferences(value: unknown): string[] {
	const valueIsArray = Array.isArray(value)

	if (valueIsArray) {
		return value.flatMap(collectReferences)
	}

	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>
		const reference =
			typeof record.$ref === 'string'
				? [
						record.$ref,
					]
				: []

		return [
			...reference,
			...Object.values(record).flatMap(collectReferences),
		]
	}

	return []
}

function hasLocalDefinitions(value: unknown): boolean {
	const valueIsArray = Array.isArray(value)

	if (valueIsArray) {
		return value.some(hasLocalDefinitions)
	}

	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>

		if ('$defs' in record || 'definitions' in record) {
			return true
		}

		return Object.values(record).some(hasLocalDefinitions)
	}

	return false
}

describe('toJsonSchema', () => {
	it('resolves local JSON definitions before publishing the schema', () => {
		const schema = toJsonSchema(
			z.object({
				payload: z.json().nullable(),
			}),
		)

		expect(hasLocalDefinitions(schema)).toBe(false)
		expect(
			collectReferences(schema).filter((reference) => {
				const pointsAtDefs = reference.startsWith('#/$defs')
				const pointsAtDefinitions = reference.startsWith('#/definitions')

				return pointsAtDefs || pointsAtDefinitions
			}),
		).toEqual([])
	})

	it('writes a nullable field as OpenAPI 3.1 does, null among its types', () => {
		const schema = toJsonSchema(z.string().nullable())

		expect(schema).toEqual({
			type: [
				'string',
				'null',
			],
		})
		expect(collectReferences(schema)).toEqual([])
		expect(JSON.stringify(schema)).not.toContain('nullable')
	})

	it('lists null in the enum of a nullable enum, or the enum would refuse it', () => {
		expect(
			toJsonSchema(
				z
					.enum([
						'a',
						'b',
					])
					.nullable(),
			),
		).toEqual({
			enum: [
				'a',
				'b',
				null,
			],
			type: [
				'string',
				'null',
			],
		})
	})

	it('joins a nullable union of primitives into one type list', () => {
		expect(
			toJsonSchema(
				z
					.union([
						z.string(),
						z.number(),
					])
					.nullable(),
			),
		).toEqual({
			type: [
				'string',
				'number',
				'null',
			],
		})
	})

	it('converts JSON Schema const values to OpenAPI 3 enums', () => {
		const schema = toJsonSchema(z.literal('ACTIVE'))

		expect(schema).toMatchObject({
			enum: [
				'ACTIVE',
			],
		})
		expect(schema).not.toHaveProperty('const')
	})

	it('removes JSON Schema propertyNames for OpenAPI 3 compatibility', () => {
		const schema = toJsonSchema(z.record(z.string(), z.unknown()))

		expect(schema).not.toHaveProperty('propertyNames')
	})

	it('publishes a field pattern, from .regex() or from .meta()', () => {
		expect(toJsonSchema(z.string().regex(/^\d{6}$/))).toMatchObject({
			pattern: '^\\d{6}$',
		})
		expect(
			toJsonSchema(
				z.string().meta({
					pattern: '^(?=[\\s\\S]*?(?:^[a-z0-9]+$))',
				}),
			),
		).toMatchObject({
			pattern: '^(?=[\\s\\S]*?(?:^[a-z0-9]+$))',
		})
		expect(
			cleanSchema({
				pattern: '^a$',
				type: 'string',
			}),
		).toHaveProperty('pattern', '^a$')
	})

	it('keeps the pattern of a nested property and of a format clients do not know', () => {
		const schema = toJsonSchema(
			z.object({
				code: z.string().regex(/^[A-Z]{3}$/),
				id: z.guid(),
			}),
		)

		expect(schema.properties?.code).toHaveProperty('pattern', '^[A-Z]{3}$')
		expect(schema.properties?.id).toHaveProperty('format', 'uuid')
		expect(schema.properties?.id).toHaveProperty('pattern')
	})

	it('publishes a prefixed id by its pattern, as a path parameter and as a field, never as a uuid', () => {
		const ID_PATTERN = '^inv_[0-9A-Za-z]{24}$'
		const parameter = toJsonSchema(PrefixedIdSchema('inv'), 'input')
		const record = toJsonSchema(
			z.object({
				invoice_id: PrefixedIdSchema('inv'),
				organization_id: PrefixedIdSchema('org'),
			}),
		)

		expect(parameter).toMatchObject({
			example: expect.stringMatching(/^inv_[0-9A-Za-z]{24}$/),
			pattern: ID_PATTERN,
			type: 'string',
		})
		expect(parameter).not.toHaveProperty('format')
		expect(record.properties?.invoice_id).toMatchObject({
			pattern: ID_PATTERN,
			type: 'string',
		})
		expect(record.properties?.organization_id).toHaveProperty(
			'pattern',
			'^org_[0-9A-Za-z]{24}$',
		)
		expect(record.properties?.invoice_id).not.toHaveProperty('format')
	})

	it('publishes an id filter of query-dsl by the pattern of its list', () => {
		const filter = toJsonSchema(
			IdsSchema({
				prefix: 'org',
			}),
			'input',
		)

		expect(filter).toHaveProperty(
			'pattern',
			'^(?:empty|present|!?org_[0-9A-Za-z]{24}(?:,org_[0-9A-Za-z]{24})*)$',
		)
		expect(filter).not.toHaveProperty('format')
	})

	it('drops the pattern Zod adds for a format clients know, keeping the format', () => {
		for (const [schema, format] of [
			[
				z.email(),
				'email',
			],
			[
				z.uuid(),
				'uuid',
			],
			[
				z.iso.datetime({
					offset: true,
				}),
				'date-time',
			],
			[
				z.iso.date(),
				'date',
			],
			[
				z.string().email(),
				'email',
			],
		] as const) {
			const json = toJsonSchema(schema)

			expect(json).toHaveProperty('format', format)
			expect(json).not.toHaveProperty('pattern')
		}
	})

	it('keeps the format pattern once Zod stops printing the format', () => {
		// A `.regex()` after a format makes Zod drop `format`, so the format's
		// pattern is the only place left that says "email".
		const schema = toJsonSchema(z.email().regex(/@acme\.com$/))

		expect(schema).not.toHaveProperty('format')
		expect(schema.allOf).toHaveLength(2)
		expect(schema.allOf).toContainEqual({
			pattern: '@acme\\.com$',
		})
	})

	it('drops a pattern whose flags JSON Schema cannot carry', () => {
		expect(toJsonSchema(z.string().regex(/^abc$/i))).not.toHaveProperty(
			'pattern',
		)
		expect(toJsonSchema(z.string().regex(/^\p{L}+$/u))).not.toHaveProperty(
			'pattern',
		)
		expect(toJsonSchema(z.string().regex(/^[a-z]+$/u))).toHaveProperty(
			'pattern',
			'^[a-z]+$',
		)
	})

	it('keeps exclusive bounds as the OpenAPI 3.1 numbers', () => {
		const schema = toJsonSchema(z.number().gt(0).lt(10))

		expect(schema).toEqual({
			exclusiveMaximum: 10,
			exclusiveMinimum: 0,
			type: 'number',
		})
	})

	it('publishes a response Date as the date-time string the client receives', () => {
		const schema = toJsonSchema(
			z.object({
				created_at: z.date().meta({
					description: 'When it was created',
				}),
				revoked_at: z.date().nullable(),
				starts_at: z.iso.datetime(),
			}),
		)

		expect(schema.properties?.created_at).toEqual({
			description: 'When it was created',
			format: 'date-time',
			type: 'string',
		})
		expect(schema.properties?.revoked_at).toEqual({
			format: 'date-time',
			type: [
				'string',
				'null',
			],
		})
		expect(schema.properties?.starts_at).toEqual({
			format: 'date-time',
			type: 'string',
		})
	})

	it('publishes a request Date as a date-time only where the server coerces the string', () => {
		const schema = toJsonSchema(
			z.object({
				instance_only: z.date(),
				since: z.coerce.date(),
			}),
			'input',
		)

		expect(schema.properties?.since).toEqual({
			format: 'date-time',
			type: 'string',
		})
		// Parsed JSON never holds a `Date`, so a plain `z.date()` refuses every
		// request value: no schema says that, and it stays empty.
		expect(schema.properties?.instance_only).toEqual({})
		expect(
			z
				.object({
					instance_only: z.date(),
				})
				.safeParse(JSON.parse('{"instance_only":"2026-11-22T10:00:00.000Z"}'))
				.success,
		).toBe(false)
	})
})

describe('toJsonSchema · a format followed by other checks', () => {
	it.each([
		[
			'email, starts with',
			z.email().startsWith('a'),
			'email',
			'^a.*',
		],
		[
			'email, ends with',
			z.string().email().endsWith('@acme.com'),
			'email',
			'.*@acme\\.com$',
		],
		[
			'url, starts with',
			z.url().startsWith('https://'),
			'uri',
			'^https:\\/\\/.*',
		],
		[
			'date-time, starts with',
			z.iso.datetime().startsWith('2'),
			'date-time',
			'^2.*',
		],
	])('keeps both rules: %s', (_, schema, format, pattern) => {
		expect(toJsonSchema(schema)).toMatchObject({
			format,
			pattern,
		})
	})

	it('keeps the format under a case check', () => {
		expect(toJsonSchema(z.email().lowercase()).format).toBe('email')
	})

	it('publishes no format for a check that is not one', () => {
		const schema = toJsonSchema(z.string().startsWith('a'))

		expect(schema.format).toBeUndefined()
		expect(schema.pattern).toBe('^a.*')
	})
})

describe('toJsonSchema · the default of an optional key', () => {
	const nullable = z.preprocess(
		(value) => value ?? null,
		z.string().nullable().prefault(null),
	)

	it('is not promised where the key stays left out', () => {
		const schema = toJsonSchema(
			z
				.object({
					note: nullable,
				})
				.partial(),
			'input',
		)

		expect(schema.properties?.note).not.toHaveProperty('default')
	})

	it('stays where leaving the key out yields it', () => {
		const schema = toJsonSchema(
			z
				.object({
					note: nullable,
					size: z.number().default(20),
				})
				.partial({
					size: true,
				}),
			'input',
		)

		expect(schema.properties?.note).toHaveProperty('default', null)
		expect(schema.properties?.size).toHaveProperty('default', 20)
	})
})

describe('createOpenApiDocument', () => {
	it('publishes OpenAPI 3.1 whatever version the builder wrote, with 3.1 schemas', () => {
		const document = createOpenApiDocument({
			components: {
				schemas: {
					Thing: {
						properties: {
							count: {
								exclusiveMinimum: true,
								minimum: 0,
								type: 'number',
							},
							note: {
								nullable: true,
								type: 'string',
							},
						},
						type: 'object',
					},
				},
			},
			info: {
				title: 'Test API',
				version: '1.0.0',
			},
			openapi: '3.0.0',
			paths: {},
		} as OpenAPIObject)

		expect(document.openapi).toBe('3.1.0')
		expect(OPENAPI_VERSION).toBe('3.1.0')
		const thing = document.components?.schemas?.Thing as SchemaObject

		expect(thing.properties).toEqual({
			count: {
				exclusiveMinimum: 0,
				type: 'number',
			},
			note: {
				type: [
					'string',
					'null',
				],
			},
		})
	})

	it('publishes request bodies and responses through reusable component references', () => {
		const document = createOpenApiDocument({
			components: {},
			info: {
				title: 'Test API',
				version: '1.0.0',
			},
			openapi: '3.0.0',
			paths: {
				'/test': {
					post: {
						operationId: 'createTest',
						requestBody: {
							content: {
								'application/json': {
									schema: {
										properties: {
											name: {
												type: 'string',
											},
										},
										required: [
											'name',
										],
										type: 'object',
									},
								},
							},
							required: true,
						},
						responses: {
							201: {
								description: 'Created',
							},
						},
					},
				},
			},
		} as OpenAPIObject)

		expect(document.paths['/test']?.post?.requestBody).toEqual({
			$ref: '#/components/requestBodies/CreateTestRequestBody',
		})
		expect(document.paths['/test']?.post?.responses?.[201]).toEqual({
			$ref: '#/components/responses/CreateTest201Response',
		})
		expect(
			document.components?.requestBodies?.CreateTestRequestBody,
		).toMatchObject({
			required: true,
		})
		expect(document.components?.responses?.CreateTest201Response).toMatchObject(
			{
				description: 'Created',
			},
		)
	})
})

describe('registerComponentSchema + applyComponentRefs', () => {
	it('rewrites top-level array responses to $ref of the registered schema', () => {
		const itemSchema = z.object({
			id: z.string(),
			name: z.string(),
		})
		registerComponentSchema('RegisteredItem', toJsonSchema(itemSchema))

		const document = {
			info: {
				title: 'T',
				version: '1',
			},
			openapi: '3.0.0',
			paths: {
				'/items': {
					get: {
						responses: {
							200: {
								content: {
									'application/json': {
										schema: {
											items: toJsonSchema(itemSchema),
											type: 'array',
										},
									},
								},
							},
						},
					},
				},
			},
		} as unknown as Parameters<typeof applyComponentRefs>[0]

		const result = applyComponentRefs(document)

		const response = result.paths['/items']?.get?.responses?.[200]
		const schema = (
			response as {
				content: Record<
					string,
					{
						schema: {
							items: {
								$ref?: string
							}
						}
					}
				>
			}
		).content['application/json'].schema
		expect(schema.items.$ref).toBe('#/components/schemas/RegisteredItem')

		// the registered schema is merged into components by the full pipeline
		const full = createOpenApiDocument(document)
		expect(full.components?.schemas).toHaveProperty('RegisteredItem')
	})
})

describe('filterDocumentByPrefix', () => {
	const document = {
		components: {
			requestBodies: {
				AdminBody: {},
				UnusedBody: {},
			},
			responses: {
				AdminResponse: {},
				UnusedResponse: {},
			},
			schemas: {
				AdminThing: {},
				BillingSummary: {},
				ExtraModel: {},
			},
		},
		info: {
			title: 'Root',
			version: '1',
		},
		openapi: '3.0.0',
		paths: {
			'/api/v1/admin/users': {
				post: {
					requestBody: {
						$ref: '#/components/requestBodies/AdminBody',
					},
					responses: {
						200: {
							$ref: '#/components/responses/AdminResponse',
						},
					},
					tags: [
						'AdminUsers',
					],
				},
			},
			'/api/v1/billing': {
				get: {
					responses: {
						200: {
							content: {
								'application/json': {
									schema: {
										$ref: '#/components/schemas/BillingSummary',
									},
								},
							},
						},
					},
					tags: [
						'Billing',
					],
				},
			},
		},
		tags: [
			{
				name: 'Billing',
			},
			{
				name: 'AdminUsers',
			},
		],
	} as unknown as Parameters<typeof filterDocumentByPrefix>[0]

	it('keeps only the prefixed paths with their tags, schemas, and bodies', () => {
		const result = filterDocumentByPrefix(
			document,
			{
				name: 'admin',
				prefix: 'admin',
				title: 'Admin API',
			},
			[
				'admin',
			],
		)

		expect(Object.keys(result.paths)).toEqual([
			'/api/v1/admin/users',
		])
		expect(result.info.title).toBe('Admin API')
		expect(result.tags).toEqual([
			{
				name: 'AdminUsers',
			},
		])
		expect(Object.keys(result.components?.schemas ?? {})).toEqual([])
		expect(
			Object.keys(
				(
					result.components as {
						requestBodies?: Record<string, unknown>
					}
				)?.requestBodies ?? {},
			),
		).toEqual([
			'AdminBody',
		])
		expect(
			Object.keys(
				(
					result.components as {
						responses?: Record<string, unknown>
					}
				)?.responses ?? {},
			),
		).toEqual([
			'AdminResponse',
		])
	})

	it('gives unprefixed paths to the default project and keeps extra schemas', () => {
		const result = filterDocumentByPrefix(
			document,
			{
				name: 'main',
				title: 'Main API',
			},
			[
				'admin',
			],
			[
				'ExtraModel',
			],
		)

		expect(Object.keys(result.paths)).toEqual([
			'/api/v1/billing',
		])
		expect(Object.keys(result.components?.schemas ?? {}).sort()).toEqual([
			'BillingSummary',
			'ExtraModel',
		])
		expect(result.tags).toEqual([
			{
				name: 'Billing',
			},
		])
	})
})

describe('toJsonSchema edge shapes', () => {
	it('cleans nested anyOf/oneOf compositions and nullable unions', () => {
		const schema = z.object({
			choice: z.union([
				z.object({
					kind: z.literal('a'),
				}),
				z.object({
					kind: z.literal('b'),
				}),
			]),
			maybe: z.string().nullable(),
			tags: z.array(z.string().min(1).max(5000)).optional(),
		})

		const result = toJsonSchema(schema)

		expect(result.type).toBe('object')
		expect(result.properties).toHaveProperty('choice')
		expect(result.properties).toHaveProperty('maybe')
	})

	it('supports input io for request schemas with defaults', () => {
		const schema = z.object({
			page: z.coerce.number().default(1),
		})

		const result = toJsonSchema(schema, 'input')

		expect(result.type).toBe('object')
	})
})

describe('filterDocumentByPrefix edge shapes', () => {
	it('skips non-operation path item members and handles missing components', () => {
		const document = {
			info: {
				title: 'Root',
				version: '1',
			},
			openapi: '3.0.0',
			paths: {
				'/api/v1/admin/things': {
					get: {
						responses: {},
					},
					parameters: [
						{
							in: 'path',
							name: 'x',
						},
					],
					summary: 'plain string member',
				},
			},
		} as unknown as Parameters<typeof filterDocumentByPrefix>[0]

		const result = filterDocumentByPrefix(
			document,
			{
				name: 'admin',
				prefix: 'admin',
				title: 'Admin API',
			},
			[
				'admin',
			],
		)

		expect(Object.keys(result.paths)).toEqual([
			'/api/v1/admin/things',
		])
		expect(result.tags).toEqual([])
	})
})

describe('cleanSchema nullable compositions', () => {
	it('keeps a union of several shapes with its null branch last', () => {
		const schema = {
			anyOf: [
				{
					type: 'null',
				},
				{
					properties: {
						a: {
							type: 'string',
						},
					},
					type: 'object',
				},
				{
					properties: {
						b: {
							type: 'string',
						},
					},
					type: 'object',
				},
			],
		} as Parameters<typeof cleanSchema>[0]

		const result = cleanSchema(schema)

		expect(result).not.toHaveProperty('nullable')
		expect(result.anyOf).toHaveLength(3)
		expect(result.anyOf?.[2]).toEqual({
			type: 'null',
		})
	})

	it('inlines a single typed variant and keeps a $ref beside its null branch', () => {
		const inlined = cleanSchema({
			anyOf: [
				{
					nullable: true,
				},
				{
					properties: {
						a: {
							type: 'string',
						},
					},
					type: 'object',
				},
			],
		} as Parameters<typeof cleanSchema>[0])
		expect(inlined).not.toHaveProperty('nullable')
		expect(inlined.anyOf).toBeUndefined()
		expect(inlined.type).toEqual([
			'object',
			'null',
		])

		const refKept = cleanSchema({
			oneOf: [
				{
					type: 'null',
				},
				{
					$ref: '#/components/schemas/Thing',
				},
			],
		} as Parameters<typeof cleanSchema>[0])
		expect(refKept).toEqual({
			oneOf: [
				{
					$ref: '#/components/schemas/Thing',
				},
				{
					type: 'null',
				},
			],
		})
	})

	it('becomes the null schema when only null variants exist', () => {
		const result = cleanSchema({
			oneOf: [
				{
					type: 'null',
				},
			],
		} as Parameters<typeof cleanSchema>[0])

		expect(result).toEqual({
			type: 'null',
		})
	})

	it('writes the OpenAPI 3.0 spelling a generator left as 3.1', () => {
		expect(
			cleanSchema({
				nullable: true,
				type: 'string',
			}),
		).toEqual({
			type: [
				'string',
				'null',
			],
		})
		expect(
			cleanSchema({
				$ref: '#/components/schemas/Thing',
				description: 'The thing',
				nullable: true,
			} as Parameters<typeof cleanSchema>[0]),
		).toEqual({
			anyOf: [
				{
					$ref: '#/components/schemas/Thing',
				},
				{
					type: 'null',
				},
			],
			description: 'The thing',
		})
		expect(
			cleanSchema({
				nullable: true,
			} as Parameters<typeof cleanSchema>[0]),
		).toEqual({
			type: 'null',
		})
		expect(
			cleanSchema({
				exclusiveMinimum: true,
				minimum: 0,
				type: 'number',
			} as Parameters<typeof cleanSchema>[0]),
		).toEqual({
			exclusiveMinimum: 0,
			type: 'number',
		})
	})

	it('reads the same whether Zod wrote anyOf with null or a type list', () => {
		const fromZod44 = cleanSchema({
			anyOf: [
				{
					anyOf: [
						{
							type: 'string',
						},
						{
							type: 'number',
						},
					],
				},
				{
					type: 'null',
				},
			],
		} as Parameters<typeof cleanSchema>[0])
		const fromZod46 = cleanSchema({
			type: [
				'string',
				'number',
				'null',
			],
		} as unknown as Parameters<typeof cleanSchema>[0])

		expect(fromZod44).toEqual(fromZod46)
	})

	it('adds null to the enum of a type list that already allows it', () => {
		expect(
			cleanSchema({
				enum: [
					'a',
				],
				type: [
					'string',
					'null',
				],
			} as unknown as Parameters<typeof cleanSchema>[0]),
		).toEqual({
			enum: [
				'a',
				null,
			],
			type: [
				'string',
				'null',
			],
		})
	})
})

describe('cleanSchema · nullable array items and field keywords', () => {
	it('writes a nullable array item as anyOf with a null branch — the spelling Kubb 4 keeps', () => {
		expect(toJsonSchema(z.array(z.string().nullable()))).toEqual({
			items: {
				anyOf: [
					{
						type: 'string',
					},
					{
						type: 'null',
					},
				],
			},
			type: 'array',
		})
		expect(
			toJsonSchema(
				z.array(
					z
						.enum([
							'a',
							'b',
						])
						.nullable(),
				),
			),
		).toEqual({
			items: {
				anyOf: [
					{
						enum: [
							'a',
							'b',
						],
						type: 'string',
					},
					{
						type: 'null',
					},
				],
			},
			type: 'array',
		})
		// A field, not an item, keeps the type list.
		expect(toJsonSchema(z.string().nullable())).toEqual({
			type: [
				'string',
				'null',
			],
		})
	})

	it('turns a 3.0 type-list item from another generator into the same union', () => {
		expect(
			cleanSchema({
				items: {
					description: 'A tag',
					type: [
						'string',
						'null',
					],
				},
				type: 'array',
			} as unknown as Parameters<typeof cleanSchema>[0]),
		).toEqual({
			items: {
				anyOf: [
					{
						type: 'string',
					},
					{
						type: 'null',
					},
				],
				description: 'A tag',
			},
			type: 'array',
		})
	})

	it('keeps default, deprecated and writeOnly beside the anyOf of a nullable $ref', () => {
		expect(
			cleanSchema({
				$ref: '#/components/schemas/Size',
				default: 'small',
				deprecated: true,
				nullable: true,
				writeOnly: true,
			} as Parameters<typeof cleanSchema>[0]),
		).toEqual({
			anyOf: [
				{
					$ref: '#/components/schemas/Size',
				},
				{
					type: 'null',
				},
			],
			default: 'small',
			deprecated: true,
			writeOnly: true,
		})
	})
})

describe('isNullableSchema', () => {
	it('reads every way a schema accepts null', () => {
		expect(
			isNullableSchema({
				type: [
					'string',
					'null',
				],
			} as unknown as Parameters<typeof isNullableSchema>[0]),
		).toBe(true)
		expect(
			isNullableSchema({
				anyOf: [
					{
						$ref: '#/components/schemas/A',
					},
					{
						type: 'null',
					},
				],
			}),
		).toBe(true)
		expect(
			isNullableSchema({
				enum: [
					'a',
					null,
				],
			}),
		).toBe(true)
		expect(
			isNullableSchema({
				nullable: true,
				type: 'string',
			}),
		).toBe(true)
	})

	it('is false for a plain type, a bare $ref and nothing', () => {
		expect(
			isNullableSchema({
				type: 'string',
			}),
		).toBe(false)
		expect(
			isNullableSchema({
				$ref: '#/components/schemas/A',
			}),
		).toBe(false)
		expect(isNullableSchema(undefined)).toBe(false)
	})
})

describe('fingerprint', () => {
	it('tells apart two schemas that differ on a field called title', () => {
		const object = (type: string) => ({
			properties: {
				title: {
					type,
				},
			},
			type: 'object',
		})

		expect(fingerprint(object('string') as never)).not.toBe(
			fingerprint(object('number') as never),
		)
	})

	it('ignores prose where it is a keyword, at any depth', () => {
		expect(
			fingerprint({
				description: 'one',
				items: {
					title: 'A',
					type: 'string',
				},
				type: 'array',
			} as never),
		).toBe(
			fingerprint({
				items: {
					type: 'string',
				},
				type: 'array',
			} as never),
		)
	})
})

describe('cleanSchema bounds', () => {
	it('removes the safe-integer noise of .int(), and keeps real bounds', () => {
		expect(toJsonSchema(z.number().int())).toEqual({
			type: 'integer',
		})
		expect(toJsonSchema(z.number().int().max(50))).toEqual(
			expect.objectContaining({
				maximum: 50,
			}),
		)
		expect(toJsonSchema(z.number().int().min(1).max(50))).toEqual(
			expect.objectContaining({
				maximum: 50,
				minimum: 1,
			}),
		)
		expect(toJsonSchema(z.string().min(1).max(5))).toEqual(
			expect.objectContaining({
				maxLength: 5,
				minLength: 1,
			}),
		)
	})
})

describe('toJsonSchema names what has an id', () => {
	const ref = (name: string) => ({
		$ref: `#/components/schemas/${name}`,
	})

	it('publishes a .meta({ id }) once and references it at every level', () => {
		const components = new Map()
		const status = z
			.enum([
				'available',
				'pending',
			])
			.meta({
				id: 'PetStatus',
				'x-fallback': 'pending',
			})
		const pet = z
			.object({
				history: z.array(status),
				previous: status.nullable(),
				status,
			})
			.meta({
				id: 'Pet',
			})
		const schema = toJsonSchema(
			z.object({
				data: z.array(pet),
				first: pet,
				labels: z.record(z.string(), status),
			}),
			'output',
			components,
		)

		expect(schema.properties).toEqual({
			data: {
				items: ref('Pet'),
				type: 'array',
			},
			first: ref('Pet'),
			labels: expect.objectContaining({
				additionalProperties: ref('PetStatus'),
			}),
		})
		expect(components.get('PetStatus')).toEqual({
			enum: [
				'available',
				'pending',
			],
			type: 'string',
			'x-fallback': 'pending',
		})
		expect(components.get('Pet')?.properties).toEqual({
			history: {
				items: ref('PetStatus'),
				type: 'array',
			},
			previous: {
				anyOf: [
					ref('PetStatus'),
					{
						type: 'null',
					},
				],
			},
			status: ref('PetStatus'),
		})
		expect(toJsonSchema(pet, 'output', components)).toEqual(ref('Pet'))
	})

	it('names the input side <id>Input only where it reads differently', () => {
		const components = new Map()
		const kind = z
			.enum([
				'cat',
				'dog',
			])
			.meta({
				id: 'PetKind',
			})
		const pet = z
			.object({
				kind,
				legs: z.number().default(4),
			})
			.meta({
				id: 'Pet',
			})
		const body = toJsonSchema(
			z.object({
				kind,
				pet,
			}),
			'input',
			components,
		)

		expect(body.properties).toEqual({
			kind: ref('PetKind'),
			pet: ref('PetInput'),
		})
		expect(components.get('PetInput')?.required).toEqual([
			'kind',
		])

		toJsonSchema(pet, 'output', components)

		expect(components.get('Pet')?.required).toEqual([
			'kind',
			'legs',
		])
	})

	it('refuses two different schemas under one id, and takes one schema twice', () => {
		const components = new Map()
		const first = z
			.object({
				name: z.string(),
			})
			.meta({
				id: 'Owner',
			})

		toJsonSchema(first, 'output', components)
		toJsonSchema(first, 'output', components)

		expect(() =>
			toJsonSchema(
				z
					.object({
						name: z.number(),
					})
					.meta({
						id: 'Owner',
					}),
				'output',
				components,
			),
		).toThrow(/two different schemas publish the component 'Owner'/)
	})

	it('never names by shape: two enums of the same values stay two', () => {
		const components = new Map()
		const values = [
			'open',
			'closed',
		] as const
		const schema = toJsonSchema(
			z.object({
				door: z.enum(values).meta({
					id: 'DoorState',
				}),
				plain: z.enum(values),
				window: z.enum(values).meta({
					id: 'WindowState',
				}),
			}),
			'output',
			components,
		)

		expect(schema.properties?.door).toEqual(ref('DoorState'))
		expect(schema.properties?.window).toEqual(ref('WindowState'))
		expect(schema.properties?.plain).toEqual({
			enum: [
				'open',
				'closed',
			],
			type: 'string',
		})
		expect([
			...components.keys(),
		]).toEqual([
			'DoorState',
			'WindowState',
		])
	})
})

describe('toJsonSchema discriminated unions', () => {
	it('names the inline variants of a named union <Union><Value> and maps them', () => {
		const components = new Map()
		const cat = z
			.object({
				kind: z.literal('cat'),
				meows: z.boolean(),
			})
			.meta({
				id: 'Cat',
			})
		const pet = z
			.discriminatedUnion('kind', [
				cat,
				z.object({
					barks: z.boolean(),
					kind: z.literal('dog'),
				}),
			])
			.meta({
				id: 'Pet',
			})

		expect(toJsonSchema(pet, 'output', components)).toEqual({
			$ref: '#/components/schemas/Pet',
		})
		expect(components.get('Pet')).toEqual({
			discriminator: {
				mapping: {
					cat: '#/components/schemas/Cat',
					dog: '#/components/schemas/PetDog',
				},
				propertyName: 'kind',
			},
			oneOf: [
				{
					$ref: '#/components/schemas/Cat',
				},
				{
					$ref: '#/components/schemas/PetDog',
				},
			],
		})
		expect(components.get('PetDog')?.properties?.kind).toEqual({
			enum: [
				'dog',
			],
			type: 'string',
		})
	})

	it('maps a union with no id when every variant has one', () => {
		const components = new Map()
		const variant = (kind: string, id: string) =>
			z
				.object({
					kind: z.literal(kind),
				})
				.meta({
					id,
				})
		const schema = toJsonSchema(
			z.object({
				shape: z.discriminatedUnion('kind', [
					variant('circle', 'Circle'),
					variant('square', 'Square'),
				]),
			}),
			'output',
			components,
		)

		expect(schema.properties?.shape).toEqual(
			expect.objectContaining({
				discriminator: {
					mapping: {
						circle: '#/components/schemas/Circle',
						square: '#/components/schemas/Square',
					},
					propertyName: 'kind',
				},
			}),
		)
	})

	it('leaves a union with no id and a nameless variant a plain oneOf', () => {
		const components = new Map()
		const schema = toJsonSchema(
			z.object({
				shape: z.discriminatedUnion('kind', [
					z.object({
						kind: z.literal('circle'),
					}),
					z.object({
						kind: z.literal('square'),
					}),
				]),
			}),
			'output',
			components,
		)

		const shape = schema.properties?.shape as SchemaObject

		expect(shape).not.toHaveProperty('discriminator')
		expect(shape.oneOf).toHaveLength(2)
		expect(components.size).toBe(0)
	})
})

describe('toJsonSchema leaves the output open', () => {
	it('drops additionalProperties: false on the output side only', () => {
		const body = z.strictObject({
			name: z.string(),
		})

		expect(toJsonSchema(body, 'output', new Map())).not.toHaveProperty(
			'additionalProperties',
		)
		expect(
			toJsonSchema(
				z.object({
					name: z.string(),
				}),
				'output',
				new Map(),
			),
		).not.toHaveProperty('additionalProperties')
		expect(toJsonSchema(body, 'input', new Map())).toEqual(
			expect.objectContaining({
				additionalProperties: false,
			}),
		)
	})
})
