import type { OpenAPIObject } from '@nestjs/swagger'
import { compileErrors, validate } from '@readme/openapi-parser'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import {
	createOpenApiDocument,
	filterDocumentByPrefix,
	publishComponentNames,
	qualifyComponentNames,
	refersToComponent,
	toJsonSchema,
} from '@/openapi/openapi.utils.js'

/*
 * The process pool of named schemas: what `@Route` publishes into when it
 * passes no map of its own. Vitest gives each file its own module, so this file
 * starts from an empty pool.
 */

// biome-ignore lint/suspicious/noExplicitAny: documents are plain JSON, read by path.
type Loose = any

const consoleProduct = z
	.object({
		name: z.string(),
		product_id: z.string(),
	})
	.meta({
		id: 'PoolProduct',
	})

const backofficeProduct = z
	.object({
		name: z.string(),
		organization_id: z.string(),
		product_id: z.string(),
	})
	.meta({
		id: 'PoolProduct',
	})

const projects = [
	{
		name: 'console',
		prefix: 'console',
		title: 'Console API',
	},
	{
		name: 'backoffice',
		prefix: 'backoffice',
		title: 'Backoffice API',
	},
	{
		name: 'management',
		prefix: 'management',
		title: 'Management API',
	},
]
const prefixes = projects.map((project) => project.prefix)

/** One `GET` answering `schema`, as `@Route` documents it. */
function getAnswering(schema: unknown) {
	return {
		get: {
			responses: {
				200: {
					content: {
						'application/json': {
							schema,
						},
					},
					description: 'OK',
				},
			},
		},
	}
}

function documentOf(paths: Record<string, unknown>): OpenAPIObject {
	return createOpenApiDocument({
		info: {
			title: 'Pool',
			version: '1',
		},
		openapi: '3.1.0',
		paths,
	} as OpenAPIObject)
}

function schemaNamesOf(document: OpenAPIObject): string[] {
	return Object.keys(document.components?.schemas ?? {}).sort()
}

/** The schema a `GET` answers, through the response moved to `components`. */
function answerOf(document: Loose, path: string): unknown {
	const response = document.paths[path].get.responses[200]
	const name = String(response.$ref).split('/').pop() as string

	return document.components.responses[name].content['application/json'].schema
}

/** The component names holding an id: `PoolProduct`, `ConsolePoolProduct2`. */
function namesHolding(document: OpenAPIObject, id: string): string[] {
	return schemaNamesOf(document).filter((name) => name.includes(id))
}

async function expectValid31(document: OpenAPIObject) {
	const result = await validate(structuredClone(document) as never)

	expect(result.valid ? '' : compileErrors(result)).toBe('')
}

describe('the process pool keeps each shape of an id', () => {
	it('pools a second shape under its own key and the same shape under the first', () => {
		expect(toJsonSchema(consoleProduct)).toEqual({
			$ref: '#/components/schemas/PoolProduct',
		})
		expect(toJsonSchema(backofficeProduct)).toEqual({
			$ref: '#/components/schemas/PoolProduct__v2',
		})
		// The same shape again, from another route: the key it already has.
		expect(toJsonSchema(consoleProduct)).toEqual({
			$ref: '#/components/schemas/PoolProduct',
		})
		expect(
			toJsonSchema(
				z
					.object({
						name: z.string(),
						product_id: z.string(),
					})
					.meta({
						id: 'PoolProduct',
					}),
			),
		).toEqual({
			$ref: '#/components/schemas/PoolProduct',
		})
	})

	it('tells two shapes apart by what they reach, not only by their own fields', () => {
		const orderOf = (
			states: [
				string,
				...string[],
			],
		) =>
			z
				.object({
					status: z.enum(states).meta({
						id: 'PoolOrderStatus',
					}),
				})
				.meta({
					id: 'PoolOrder',
				})

		expect(
			toJsonSchema(
				orderOf([
					'open',
				]),
			),
		).toEqual({
			$ref: '#/components/schemas/PoolOrder',
		})
		expect(
			toJsonSchema(
				orderOf([
					'open',
					'paid',
				]),
			),
		).toEqual({
			$ref: '#/components/schemas/PoolOrder__v2',
		})

		const document = documentOf({}) as Loose

		expect(document.components.schemas.PoolOrder__v2.properties.status).toEqual(
			{
				$ref: '#/components/schemas/PoolOrderStatus__v2',
			},
		)
		expect(document.components.schemas.PoolOrder.properties.status).toEqual({
			$ref: '#/components/schemas/PoolOrderStatus',
		})
	})

	it('says which id a pooled reference stands for', () => {
		expect(
			refersToComponent(toJsonSchema(backofficeProduct), 'PoolProduct'),
		).toBe(true)
		expect(refersToComponent(toJsonSchema(consoleProduct), 'PoolProduct')).toBe(
			true,
		)
		expect(
			refersToComponent(
				{
					$ref: '#/components/schemas/PoolProduct__v2',
				},
				'PoolProduct__v2',
			),
		).toBe(false)
		expect(
			refersToComponent(
				{
					$ref: '#/$defs/PoolProduct',
				},
				'PoolProduct',
			),
		).toBe(false)
		expect(
			refersToComponent(
				{
					type: 'string',
				},
				'PoolProduct',
			),
		).toBe(false)
		expect(refersToComponent(undefined, 'PoolProduct')).toBe(false)
	})

	it('still refuses two shapes of an id in one map of its own', () => {
		const components = new Map()

		toJsonSchema(consoleProduct, 'output', components)
		toJsonSchema(consoleProduct, 'output', components)

		expect(() => toJsonSchema(backofficeProduct, 'output', components)).toThrow(
			/two different schemas publish the component 'PoolProduct'/,
		)
	})

	it('refuses two shapes of an id inside one schema, as it always did', () => {
		expect(() =>
			toJsonSchema(
				z.object({
					first: consoleProduct,
					second: backofficeProduct,
				}),
			),
		).toThrow(/PoolProduct/)
	})
})

describe('each document publishes its own shape under the id', () => {
	it('gives two audiences each their own PoolProduct', async () => {
		const document = documentOf({
			'/api/v1/backoffice/products': getAnswering(
				toJsonSchema(backofficeProduct),
			),
			'/api/v1/console/products': getAnswering(toJsonSchema(consoleProduct)),
		})
		const consoleDocument = filterDocumentByPrefix(
			document,
			projects[0] as (typeof projects)[0],
			prefixes,
		) as Loose
		const backofficeDocument = filterDocumentByPrefix(
			document,
			projects[1] as (typeof projects)[1],
			prefixes,
		) as Loose

		expect(schemaNamesOf(consoleDocument)).toEqual([
			'PoolProduct',
		])
		expect(
			Object.keys(consoleDocument.components.schemas.PoolProduct.properties),
		).toEqual([
			'name',
			'product_id',
		])
		expect(schemaNamesOf(backofficeDocument)).toEqual([
			'PoolProduct',
		])
		expect(
			Object.keys(backofficeDocument.components.schemas.PoolProduct.properties),
		).toEqual([
			'name',
			'organization_id',
			'product_id',
		])
		expect(answerOf(backofficeDocument, '/api/v1/backoffice/products')).toEqual(
			{
				$ref: '#/components/schemas/PoolProduct',
			},
		)
		expect(JSON.stringify(backofficeDocument)).not.toContain('__v')

		await expectValid31(consoleDocument)
		await expectValid31(backofficeDocument)
	})

	it('refuses one document that reaches two shapes of an id, naming each operation', () => {
		const document = documentOf({
			'/api/v1/console/archived': getAnswering(toJsonSchema(backofficeProduct)),
			'/api/v1/console/products': getAnswering(toJsonSchema(consoleProduct)),
		})

		expect(() =>
			filterDocumentByPrefix(
				document,
				projects[0] as (typeof projects)[0],
				prefixes,
			),
		).toThrow(
			/two different schemas publish the component 'PoolProduct' in Console API — .*shape 1: GET \/api\/v1\/console\/products; shape 2: GET \/api\/v1\/console\/archived/,
		)
	})

	it('finds a shape reached through another component or a moved request body', () => {
		const wrapper = z
			.object({
				product: backofficeProduct,
			})
			.meta({
				id: 'PoolWrapper',
			})
		const document = documentOf({
			'/api/v1/console/products': {
				...getAnswering(toJsonSchema(consoleProduct)),
				post: {
					requestBody: {
						content: {
							'application/json': {
								schema: toJsonSchema(wrapper, 'input'),
							},
						},
					},
					responses: {},
				},
			},
		})

		expect(() => publishComponentNames(document, 'Console API')).toThrow(
			/'PoolProduct' in Console API.*shape 2: POST \/api\/v1\/console\/products/,
		)
	})

	it('leaves out, in a single document, a shape no operation reaches', async () => {
		const document = publishComponentNames(
			documentOf({
				'/api/v1/products': getAnswering(toJsonSchema(backofficeProduct)),
			}),
		) as Loose

		expect(document.components.schemas.PoolProduct.properties).toHaveProperty(
			'organization_id',
		)
		expect(JSON.stringify(document)).not.toContain('__v')
		await expectValid31(document)
	})

	it('names a document by its title when no name is given', () => {
		const document = documentOf({
			'/api/v1/a': getAnswering(toJsonSchema(consoleProduct)),
			'/api/v1/b': getAnswering(toJsonSchema(backofficeProduct)),
		})

		expect(() => publishComponentNames(document)).toThrow(
			/'PoolProduct' in Pool —/,
		)
	})
})

describe('the combined document names each shape after its audiences', () => {
	it('qualifies only the ids with several shapes, by the projects that reach each', async () => {
		const plain = z
			.object({
				label: z.string(),
			})
			.meta({
				id: 'PoolLabel',
			})
		const document = documentOf({
			'/api/v1/backoffice/products': getAnswering(
				toJsonSchema(backofficeProduct),
			),
			'/api/v1/console/labels': getAnswering(toJsonSchema(plain)),
			'/api/v1/console/products': getAnswering(toJsonSchema(consoleProduct)),
			'/api/v1/management/products': getAnswering(
				toJsonSchema(backofficeProduct),
			),
		})
		const combined = qualifyComponentNames(
			document,
			projects,
			prefixes,
		) as Loose

		expect(namesHolding(combined, 'PoolProduct')).toEqual([
			'BackofficeManagementPoolProduct',
			'ConsolePoolProduct',
		])
		expect(combined.components.schemas).toHaveProperty('PoolLabel')
		expect(answerOf(combined, '/api/v1/console/products')).toEqual({
			$ref: '#/components/schemas/ConsolePoolProduct',
		})
		expect(answerOf(combined, '/api/v1/management/products')).toEqual({
			$ref: '#/components/schemas/BackofficeManagementPoolProduct',
		})
		await expectValid31(combined)
	})

	it('skips a name another id holds, and keeps the id of a shape alone in its document', () => {
		const taken = z
			.object({
				taken: z.boolean(),
			})
			.meta({
				id: 'ConsolePoolProduct',
			})
		const document = documentOf({
			'/api/v1/backoffice/products': getAnswering(
				toJsonSchema(backofficeProduct),
			),
			'/api/v1/console/products': getAnswering(toJsonSchema(consoleProduct)),
			'/api/v1/console/taken': getAnswering(toJsonSchema(taken)),
			'/api/v1/elsewhere': getAnswering(toJsonSchema(consoleProduct)),
		})
		const combined = qualifyComponentNames(
			document,
			projects.slice(0, 2),
			prefixes,
		) as Loose

		expect(namesHolding(combined, 'PoolProduct')).toEqual([
			'BackofficePoolProduct',
			'ConsolePoolProduct',
			'ConsolePoolProduct2',
		])
		expect(answerOf(combined, '/api/v1/elsewhere')).toEqual({
			$ref: '#/components/schemas/ConsolePoolProduct2',
		})

		const single = qualifyComponentNames(
			documentOf({
				'/api/v1/backoffice/products': getAnswering(
					toJsonSchema(backofficeProduct),
				),
			}),
			projects,
			prefixes,
		) as Loose

		expect(single.components.schemas.PoolProduct.properties).toHaveProperty(
			'organization_id',
		)
		expect(JSON.stringify(single)).not.toContain('__v')
	})

	it('rewrites a discriminator mapping with the names it gives', async () => {
		const petOf = (extra: z.ZodRawShape) =>
			z
				.discriminatedUnion('kind', [
					z.object({
						kind: z.literal('dog'),
						...extra,
					}),
					z.object({
						kind: z.literal('cat'),
					}),
				])
				.meta({
					id: 'PoolPet',
				})
		const document = documentOf({
			'/api/v1/backoffice/pets': getAnswering(
				toJsonSchema(
					petOf({
						chip: z.string(),
					}),
				),
			),
			'/api/v1/console/pets': getAnswering(toJsonSchema(petOf({}))),
		})
		const combined = qualifyComponentNames(
			document,
			projects,
			prefixes,
		) as Loose
		const backofficeDocument = filterDocumentByPrefix(
			document,
			projects[1] as (typeof projects)[1],
			prefixes,
		) as Loose

		expect(combined.components.schemas.BackofficePoolPet.discriminator).toEqual(
			{
				mapping: {
					cat: '#/components/schemas/PoolPetCat',
					dog: '#/components/schemas/BackofficePoolPetDog',
				},
				propertyName: 'kind',
			},
		)
		expect(backofficeDocument.components.schemas.PoolPet.discriminator).toEqual(
			{
				mapping: {
					cat: '#/components/schemas/PoolPetCat',
					dog: '#/components/schemas/PoolPetDog',
				},
				propertyName: 'kind',
			},
		)
		expect(
			backofficeDocument.components.schemas.PoolPetDog.properties,
		).toHaveProperty('chip')
		await expectValid31(combined)
		await expectValid31(backofficeDocument)
	})
})
