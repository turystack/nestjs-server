import { compileErrors, validate } from '@readme/openapi-parser'
import { createExceptions } from '@turystack/exceptions'
import {
	PaginatedResponseSchema,
	PaginationSchema,
	QuerySchema,
} from '@turystack/query-dsl'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import {
	contractDocument,
	defineContract,
	defineRoute,
} from '@/contract/index.js'

const boardExceptions = createExceptions((builder) =>
	builder.module('board', {
		notFound: [
			'missing',
		],
	}),
)

const boardSize = z
	.enum([
		'small',
		'large',
	])
	.meta({
		id: 'BoardSize',
	})

const owner = z
	.object({
		name: z.string(),
	})
	.meta({
		id: 'BoardOwner',
	})

// Every spelling of null, bound and example that differs between 3.0 and 3.1.
const board = z
	.object({
		board_id: z.string(),
		color: z
			.enum([
				'red',
				'blue',
			])
			.nullable(),
		length: z.number().gt(0).lt(300),
		note: z.string().nullable().meta({
			description: 'What the owner wrote',
			example: 'Sem reparos',
		}),
		owner: owner.nullable(),
		previous_size: boardSize.nullable(),
		retired_at: z.date().nullable(),
		size: boardSize,
		tags: z
			.array(z.string())
			.nullable()
			.meta({
				examples: [
					[
						'freeride',
					],
				],
			}),
		volume: z
			.union([
				z.string(),
				z.number(),
			])
			.nullable(),
		wing: z
			.object({
				area: z.number().int().min(1),
			})
			.nullable(),
	})
	.meta({
		id: 'Board',
	})

const sample = {
	board_id: 'brd_1',
	color: null,
	length: 140,
	note: null,
	owner: null,
	previous_size: null,
	retired_at: null,
	size: 'small' as const,
	tags: null,
	volume: null,
	wing: null,
}

const contract = defineContract({
	routes: [
		defineRoute({
			audience: 'member',
			method: 'GET',
			mocks: {
				default: {
					data: [
						sample,
					],
					meta: {
						limit: 10,
						mode: 'page' as const,
						page: 1,
						total_items: 1,
						total_pages: 1,
					},
				},
			},
			operationId: 'getBoards',
			path: 'boards',
			query: QuerySchema({
				pagination: PaginationSchema(),
				size: boardSize.optional(),
			}),
			response: PaginatedResponseSchema(board),
			summary: 'List boards',
			tag: 'Board',
		}),
		defineRoute({
			audience: 'member',
			body: board.pick({
				color: true,
				length: true,
				note: true,
			}),
			exceptions: [
				boardExceptions.missing,
			],
			method: 'PATCH',
			mocks: {
				default: sample,
				missing: boardExceptions.missing,
			},
			operationId: 'patchBoardsBoardId',
			path: 'boards/{board_id}',
			pathParameters: z.object({
				board_id: z.string(),
			}),
			response: board,
			summary: 'Change a board',
			tag: 'Board',
		}),
	],
	title: 'Boards',
})

// biome-ignore lint/suspicious/noExplicitAny: the document is plain JSON, read by path.
type Loose = any

const document = contractDocument(contract, 'member') as Loose

/** Every object in a JSON value, with the path that reaches it. */
function* objectsOf(
	value: unknown,
	path = '#',
): Generator<
	[
		string,
		Record<string, unknown>,
	]
> {
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries()) {
			yield* objectsOf(item, `${path}/${index}`)
		}

		return
	}

	if (value && typeof value === 'object') {
		yield [
			path,
			value as Record<string, unknown>,
		]

		for (const [key, item] of Object.entries(value)) {
			yield* objectsOf(item, `${path}/${key}`)
		}
	}
}

describe('contractDocument · OpenAPI 3.1', () => {
	it('declares 3.1.0', () => {
		expect(document.openapi).toBe('3.1.0')
	})

	it('is a document @readme/openapi-parser validates as 3.1, with no error', async () => {
		const result = await validate(structuredClone(document))

		expect(result.valid ? '' : compileErrors(result)).toBe('')
		expect(result.valid).toBe(true)
		expect(result.specification).toBe('OpenAPI')
	})

	it('writes no OpenAPI 3.0 keyword: no nullable, no boolean exclusive bound', () => {
		const leftovers = [
			...objectsOf(document.components.schemas),
		].filter(
			([, schema]) =>
				'nullable' in schema ||
				typeof schema.exclusiveMinimum === 'boolean' ||
				typeof schema.exclusiveMaximum === 'boolean',
		)

		expect(leftovers).toEqual([])
	})

	it('spells each nullable field the 3.1 way', () => {
		const properties = document.components.schemas.Board.properties

		expect(properties.note).toEqual({
			description: 'What the owner wrote',
			example: 'Sem reparos',
			type: [
				'string',
				'null',
			],
		})
		expect(properties.color).toEqual({
			enum: [
				'red',
				'blue',
				null,
			],
			type: [
				'string',
				'null',
			],
		})
		expect(properties.owner).toEqual({
			anyOf: [
				{
					$ref: '#/components/schemas/BoardOwner',
				},
				{
					type: 'null',
				},
			],
		})
		expect(properties.volume).toEqual({
			type: [
				'string',
				'number',
				'null',
			],
		})
		expect(properties.wing.type).toEqual([
			'object',
			'null',
		])
		expect(properties.retired_at).toEqual({
			format: 'date-time',
			type: [
				'string',
				'null',
			],
		})
		expect(properties.length).toEqual({
			exclusiveMaximum: 300,
			exclusiveMinimum: 0,
			type: 'number',
		})
		expect(properties.tags.examples).toEqual([
			[
				'freeride',
			],
		])
	})

	it('is refused by the same validator when it claims 3.0, which is why it says 3.1', async () => {
		const result = await validate({
			...structuredClone(document),
			openapi: '3.0.3',
		})

		expect(result.valid).toBe(false)
	})
})
