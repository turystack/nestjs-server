import { ConflictError, NotFoundError } from '@turystack/exceptions'
import { PrefixedIdSchema } from '@turystack/fields'
import {
	PaginatedResponseSchema,
	PaginationSchema,
	QuerySchema,
} from '@turystack/query-dsl'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { exampleOf, FORBIDDEN_MESSAGE } from '@/contract/contract.mocks.js'
import type { ContractMockInput } from '@/contract/contract.types.js'
import {
	defineContract,
	defineRoute,
	failure,
	scenarioTags,
	verifyContract,
} from '@/contract/index.js'

class SlugTaken extends ConflictError {
	static readonly code = 'shop.slug_taken'

	constructor() {
		super('Slug taken', undefined, SlugTaken.code)
	}
}

class ShopNotFound extends NotFoundError {
	static readonly code = 'shop.shop_not_found'

	constructor() {
		super('Shop not found', undefined, ShopNotFound.code)
	}
}

const shop = z
	.object({
		closed_at: z.date().nullable(),
		name: z.string().meta({
			description: 'Display name',
			example: 'Acme',
		}),
		note: z.string().optional(),
		opened_at: z.date().meta({
			description: 'Opening instant',
			example: '2026-08-12T10:00:00.000Z',
		}),
		shop_id: z.uuid().meta({
			description: 'Shop id',
			example: '01930f4a-3d10-7f42-a81b-6c2e9d5f4a00',
		}),
		status: z.enum([
			'open',
			'closed',
		]),
	})
	.meta({
		id: 'Shop',
	})

const shopPathParameters = z.object({
	shop_id: z.uuid(),
})

describe('exampleOf', () => {
	it('builds an object from the examples, a Date where the field is z.date()', () => {
		expect(exampleOf(shop)?.value).toEqual({
			closed_at: null,
			name: 'Acme',
			opened_at: new Date('2026-08-12T10:00:00.000Z'),
			shop_id: '01930f4a-3d10-7f42-a81b-6c2e9d5f4a00',
			status: 'open',
		})
	})

	it('answers a prefixed id with the example it declares, an id its schema accepts', () => {
		const invoiceId = PrefixedIdSchema('inv')
		const example = exampleOf(invoiceId)?.value

		expect(example).toMatch(/^inv_[0-9A-Za-z]{24}$/)
		expect(invoiceId.safeParse(example).success).toBe(true)
	})

	it('holds one generated item in an array, or the array its example declares', () => {
		expect(exampleOf(z.array(z.literal('x')))?.value).toEqual([
			'x',
		])
		expect(
			exampleOf(
				z.array(z.string()).meta({
					example: [],
				}),
			)?.value,
		).toEqual([])
	})

	it('gives each type a value of its own when no example is declared', () => {
		expect(
			exampleOf(
				z.object({
					at: z.iso.datetime(),
					both: z.intersection(
						z.object({
							left: z.literal(1),
						}),
						z.object({
							right: z.literal(2),
						}),
					),
					count: z.number(),
					email: z.email(),
					flag: z.boolean(),
					lazy: z.lazy(() => z.literal('later')),
					missing: z.null(),
					pair: z.tuple([
						z.literal(1),
						z.string(),
					]),
					piped: z.string().pipe(z.string()),
					read: z.string().readonly(),
					tags: z.record(z.string(), z.string()),
					text: z.string(),
					union: z.union([
						z.literal('a'),
						z.number(),
					]),
					wrapped: z.string().default('fallback'),
				}),
			)?.value,
		).toEqual({
			at: '2026-01-01T00:00:00.000Z',
			both: {
				left: 1,
				right: 2,
			},
			count: 0,
			email: 'person@example.com',
			flag: false,
			lazy: 'later',
			missing: null,
			pair: [
				1,
				'string',
			],
			piped: 'string',
			read: 'string',
			tags: {},
			text: 'string',
			union: 'a',
			wrapped: 'string',
		})
	})

	it('reads a default when what it wraps gives nothing', () => {
		expect(exampleOf(z.custom<string>().default('kept'))?.value).toBe('kept')
		expect(exampleOf(z.date())?.value).toEqual(
			new Date('2026-01-01T00:00:00.000Z'),
		)
	})

	it('answers nothing when a required field gives no value', () => {
		expect(
			exampleOf(
				z.object({
					value: z.custom<string>(),
				}),
			),
		).toBeUndefined()
		expect(
			exampleOf(
				z.tuple([
					z.custom<string>(),
				]),
			),
		).toBeUndefined()
		expect(
			exampleOf(
				z.intersection(
					z.object({}),
					z.object({
						value: z.custom<string>(),
					}),
				),
			),
		).toBeUndefined()
		expect(
			exampleOf(
				z.union([
					z.custom<string>(),
				]),
			),
		).toBeUndefined()
	})

	it('coerces a declared example through wrappers, unions and arrays', () => {
		const schema = z
			.object({
				at: z.date().optional(),
				either: z.union([
					z.date(),
					z.number(),
				]),
				list: z.array(z.date()),
				untouched: z.number(),
			})
			.meta({
				example: {
					at: '2026-02-01T00:00:00.000Z',
					either: '2026-03-01T00:00:00.000Z',
					extra: 'kept',
					list: [
						'2026-04-01T00:00:00.000Z',
					],
					untouched: 3,
				},
			})

		expect(exampleOf(schema)?.value).toEqual({
			at: new Date('2026-02-01T00:00:00.000Z'),
			either: new Date('2026-03-01T00:00:00.000Z'),
			extra: 'kept',
			list: [
				new Date('2026-04-01T00:00:00.000Z'),
			],
			untouched: 3,
		})
		expect(
			exampleOf(
				z.date().meta({
					example: null,
				}),
			)?.value,
		).toBeNull()
		expect(
			exampleOf(
				z
					.union([
						z.number(),
					])
					.meta({
						example: 'not a number',
					}),
			)?.value,
		).toBe('not a number')
	})
})

describe('defineRoute without written mocks', () => {
	it('answers the default built from the response', () => {
		const route = defineRoute({
			audience: 'console',
			method: 'GET',
			operationId: 'getShopsShopId',
			path: 'shops/{shop_id}',
			pathParameters: shopPathParameters,
			response: shop,
			summary: 'Get a shop',
			tag: 'Shop',
		})

		expect(route.mocks.default).toEqual(exampleOf(shop)?.value)
		expect(Object.keys(route.mocks)).toEqual([
			'default',
		])
	})

	it('answers nothing by default on a route without a response', () => {
		const route = defineRoute({
			audience: 'console',
			can: 'none',
			impact: 'none',
			method: 'DELETE',
			operationId: 'deleteShopsShopId',
			path: 'shops/{shop_id}',
			pathParameters: shopPathParameters,
			summary: 'Delete a shop',
			tag: 'Shop',
		})

		expect(Object.hasOwn(route.mocks, 'default')).toBe(true)
		expect(route.mocks.default).toBeUndefined()
	})

	it('makes a page agree with its rows, with the page size the query defaults to', () => {
		const route = defineRoute({
			audience: 'console',
			kind: 'list',
			method: 'GET',
			operationId: 'getShops',
			path: 'shops',
			query: QuerySchema({
				pagination: PaginationSchema({
					defaultLimit: 20,
					maxLimit: 50,
				}),
			}),
			response: PaginatedResponseSchema(shop),
			summary: 'List the shops',
			tag: 'Shop',
		})

		expect(route.mocks.default).toMatchObject({
			data: [
				{
					name: 'Acme',
				},
			],
			meta: {
				limit: 20,
				page: 1,
				total_items: 1,
				total_pages: 1,
			},
		})
		expect(route.mocks.empty).toMatchObject({
			data: [],
			meta: {
				limit: 20,
				total_items: 0,
				total_pages: 0,
			},
		})
		expect(route.mocks.denied).toEqual(
			failure(403, 'access.forbidden', FORBIDDEN_MESSAGE),
		)
		expect(
			verifyContract(
				defineContract({
					routes: [
						route,
					],
					title: 'Shops',
				}),
			),
		).toEqual([])
	})

	it('refuses a response it cannot build, or one its examples do not fit', () => {
		expect(() =>
			defineRoute({
				audience: 'console',
				method: 'GET',
				operationId: 'getShops',
				path: 'shops',
				response: z.object({
					value: z.custom<string>(),
				}),
				summary: 'List the shops',
				tag: 'Shop',
			}),
		).toThrow(/cannot be built from its fields/)
		expect(() =>
			defineRoute({
				audience: 'console',
				method: 'GET',
				operationId: 'getShops',
				path: 'shops',
				response: z.object({
					name: z.string().min(3).meta({
						example: 'x',
					}),
				}),
				summary: 'List the shops',
				tag: 'Shop',
			}),
		).toThrow(/does not fit it \(name/)
	})
})

describe('a catalogue class written as a mock', () => {
	it('answers as the real API answers the thrown exception', () => {
		const route = defineRoute({
			audience: 'console',
			exceptions: [
				ShopNotFound,
			],
			method: 'GET',
			mocks: {
				error: ShopNotFound,
			},
			operationId: 'getShopsShopId',
			path: 'shops/{shop_id}',
			pathParameters: shopPathParameters,
			response: shop,
			summary: 'Get a shop',
			tag: 'Shop',
		})

		expect(route.mocks.error).toEqual(
			failure(404, 'shop.shop_not_found', 'Shop not found'),
		)
	})

	it('is held to the declared exceptions like any failure', () => {
		expect(() =>
			defineRoute({
				audience: 'console',
				method: 'GET',
				mocks: {
					error: ShopNotFound,
				},
				operationId: 'getShopsShopId',
				path: 'shops/{shop_id}',
				pathParameters: shopPathParameters,
				response: shop,
				summary: 'Get a shop',
				tag: 'Shop',
			}),
		).toThrow(/do not declare it/)
	})
})

describe('the scenarios a kind derives', () => {
	const updateShop = (overrides: Partial<Parameters<typeof defineRoute>[0]>) =>
		defineRoute({
			audience: 'console',
			body: z.object({
				name: z.string(),
			}),
			exceptions: [
				ShopNotFound,
				SlugTaken,
			],
			kind: 'update',
			method: 'PATCH',
			operationId: 'patchShopsShopId',
			path: 'shops/{shop_id}',
			pathParameters: shopPathParameters,
			response: shop,
			summary: 'Update a shop',
			tag: 'Shop',
			...overrides,
		})

	it('adds denied and one scenario per declared exception no mock answers', () => {
		const route = updateShop({
			mocks: {
				error: ShopNotFound,
			},
		})

		expect(Object.keys(route.mocks).sort()).toEqual([
			'default',
			'denied',
			'error',
			'slug_taken',
		])
		expect(route.mocks.slug_taken).toEqual(
			failure(409, 'shop.slug_taken', 'Slug taken'),
		)
		expect(
			scenarioTags(
				defineContract({
					routes: [
						route,
					],
					title: 'Shops',
				}),
			),
		).toEqual([
			'@console.patchShopsShopId:default',
			'@console.patchShopsShopId:denied',
			'@console.patchShopsShopId:error',
			'@console.patchShopsShopId:slug_taken',
		])
	})

	it('keeps a written scenario over the derived one of its name', () => {
		const route = updateShop({
			mocks: {
				denied: SlugTaken,
			},
		})

		expect(route.mocks.denied).toEqual(
			failure(409, 'shop.slug_taken', 'Slug taken'),
		)
		expect(route.mocks.slug_taken).toBeUndefined()
		expect(route.mocks.shop_not_found).toBeDefined()
	})

	it('derives no denied on the public audience', () => {
		const route = defineRoute({
			audience: 'auth',
			exceptions: [
				SlugTaken,
			],
			kind: 'create',
			method: 'POST',
			operationId: 'postShops',
			path: 'shops',
			response: shop,
			status: 201,
			summary: 'Open a shop',
			tag: 'Shop',
		})

		expect(Object.keys(route.mocks).sort()).toEqual([
			'default',
			'slug_taken',
		])
	})

	it('leaves out what unreachable names, with its reason', () => {
		const route = defineRoute({
			audience: 'console',
			kind: 'list',
			method: 'GET',
			operationId: 'getShops',
			path: 'shops',
			response: z.object({
				data: z.array(shop),
			}),
			summary: 'List the shops',
			tag: 'Shop',
			unreachable: {
				empty: 'the platform shop is always listed',
			},
		})

		expect(Object.keys(route.mocks).sort()).toEqual([
			'default',
			'denied',
		])
	})

	it('accepts each kind on its own method only', () => {
		const action = defineRoute({
			audience: 'console',
			can: 'none',
			impact: 'none',
			kind: 'action',
			method: 'POST',
			operationId: 'postShopsShopIdClose',
			path: 'shops/{shop_id}:close',
			pathParameters: shopPathParameters,
			summary: 'Close a shop',
			tag: 'Shop',
		})
		const removal = defineRoute({
			audience: 'console',
			can: 'none',
			impact: 'none',
			kind: 'delete',
			method: 'DELETE',
			operationId: 'deleteShopsShopId',
			path: 'shops/{shop_id}',
			pathParameters: shopPathParameters,
			summary: 'Delete a shop',
			tag: 'Shop',
		})
		const read = defineRoute({
			audience: 'console',
			kind: 'read',
			method: 'GET',
			operationId: 'getShopsShopId',
			path: 'shops/{shop_id}',
			pathParameters: shopPathParameters,
			response: shop,
			summary: 'Get a shop',
			tag: 'Shop',
		})

		expect(Object.keys(action.mocks)).toEqual([
			'default',
			'denied',
		])
		expect(Object.keys(removal.mocks)).toEqual([
			'default',
			'denied',
		])
		expect(Object.keys(read.mocks)).toEqual([
			'default',
			'denied',
		])
		expect(() =>
			updateShop({
				method: 'POST',
				path: 'shops',
			}),
		).toThrow(/kind 'update' is a PATCH or a PUT/)
		expect(() =>
			updateShop({
				kind: 'fetch' as never,
			}),
		).toThrow(/kind 'fetch' is none of/)
	})

	it('refuses a kind on an impact read', () => {
		expect(() =>
			defineRoute({
				audience: 'console',
				kind: 'read',
				method: 'GET',
				operationId: 'getShopsShopIdImpact',
				path: 'shops/{shop_id}/impact',
				pathParameters: shopPathParameters,
				response: z.object({}),
				summary: 'Get the impact on a shop',
				tag: 'Shop',
			}),
		).toThrow(/an impact read declares no kind/)
	})

	it('refuses a list that answers no data array, unless empty is written', () => {
		expect(() =>
			defineRoute({
				audience: 'console',
				kind: 'list',
				method: 'GET',
				operationId: 'getShops',
				path: 'shops',
				response: shop,
				summary: 'List the shops',
				tag: 'Shop',
			}),
		).toThrow(/kind 'list' answers/)

		const written = defineRoute({
			audience: 'console',
			kind: 'list',
			method: 'GET',
			mocks: {
				empty: exampleOf(shop)?.value as z.input<typeof shop>,
			},
			operationId: 'getShops',
			path: 'shops',
			response: shop,
			summary: 'List the shops',
			tag: 'Shop',
		})

		expect(written.mocks.empty).toEqual(exampleOf(shop)?.value)
	})

	it('refuses an unreachable the kind does not derive, one without reason, and one written', () => {
		expect(() =>
			updateShop({
				unreachable: {
					empty: 'never a list',
				},
			}),
		).toThrow(/derives no such scenario/)
		expect(() =>
			updateShop({
				unreachable: {
					teapot: 'no such scenario',
				},
			}),
		).toThrow(/derives no such scenario/)
		expect(() =>
			updateShop({
				unreachable: {
					denied: ' ',
				},
			}),
		).toThrow(/with no reason/)
		expect(() =>
			updateShop({
				mocks: {
					slug_taken: ShopNotFound,
				},
				unreachable: {
					slug_taken: 'never taken',
				},
			}),
		).toThrow(/one or the other/)
		expect(() =>
			defineRoute({
				audience: 'console',
				kind: 'list',
				method: 'GET',
				mocks: {
					empty: {
						data: [],
					},
				},
				operationId: 'getShops',
				path: 'shops',
				response: z.object({
					data: z.array(shop),
				}),
				summary: 'List the shops',
				tag: 'Shop',
				unreachable: {
					empty: 'never empty',
				},
			}),
		).toThrow(/one or the other/)
	})

	it('refuses unreachable on a route with neither a kind nor an impact read', () => {
		expect(() =>
			defineRoute({
				audience: 'console',
				method: 'GET',
				operationId: 'getShopsShopId',
				path: 'shops/{shop_id}',
				pathParameters: shopPathParameters,
				response: shop,
				summary: 'Get a shop',
				tag: 'Shop',
				unreachable: {
					denied: 'public',
				},
			}),
		).toThrow(/nor declares a kind/)
	})
})

describe('what is written only when it departs from what is derived', () => {
	const readShop = (
		mocks: Record<string, ContractMockInput<z.input<typeof shop>, unknown>>,
	) =>
		defineRoute({
			audience: 'console',
			exceptions: [
				ShopNotFound,
			],
			kind: 'read',
			method: 'GET',
			mocks,
			operationId: 'getShopsShopId',
			path: 'shops/{shop_id}',
			pathParameters: shopPathParameters,
			response: shop,
			summary: 'Get a shop',
			tag: 'Shop',
		})

	it('refuses a written denied the kind derives', () => {
		expect(() =>
			readShop({
				denied: failure(403, 'access.forbidden', 'Sem permissão.'),
			}),
		).toThrow(/'denied' is written, and the route's kind derives it/)
	})

	it('refuses a declared exception written under the name the kind derives', () => {
		expect(() =>
			readShop({
				shop_not_found: ShopNotFound,
			}),
		).toThrow(/'shop_not_found' is written, and the route's kind derives it/)
	})

	it('refuses a failure() written for a declared exception, at its status', () => {
		expect(() =>
			readShop({
				error: failure(404, 'shop.shop_not_found', 'Loja não encontrada.'),
			}),
		).toThrow(/write its catalogue class instead/)
	})

	it('refuses a written default the examples build', () => {
		expect(() =>
			readShop({
				default: exampleOf(shop)?.value as z.input<typeof shop>,
			}),
		).toThrow(/the written 'default' is the one the response's examples build/)
		expect(() =>
			defineRoute({
				audience: 'console',
				can: 'none',
				impact: 'none',
				method: 'DELETE',
				mocks: {
					default: undefined,
				},
				operationId: 'deleteShopsShopId',
				path: 'shops/{shop_id}',
				pathParameters: shopPathParameters,
				summary: 'Delete a shop',
				tag: 'Shop',
			}),
		).toThrow(/the written 'default' is the one/)
	})

	it('keeps a written default the examples do not build', () => {
		const route = readShop({
			default: {
				...(exampleOf(shop)?.value as z.input<typeof shop>),
				name: 'Rota Sul',
			},
		})

		expect(route.mocks.default).toMatchObject({
			name: 'Rota Sul',
		})
		expect(
			defineRoute({
				audience: 'console',
				method: 'GET',
				mocks: {
					default: {
						value: 'kept',
					},
				},
				operationId: 'getShops',
				path: 'shops',
				response: z.object({
					value: z.custom<string>(),
				}),
				summary: 'List the shops',
				tag: 'Shop',
			}).mocks.default,
		).toEqual({
			value: 'kept',
		})
	})
})
