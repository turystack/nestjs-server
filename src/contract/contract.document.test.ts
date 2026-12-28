import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { createExceptions, RequiredActionError } from '@turystack/exceptions'
import {
	PagePaginatedResponseSchema,
	PagePaginationSchema,
	PaginatedResponseSchema,
	PaginationSchema,
	QuerySchema,
} from '@turystack/query-dsl'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { failureOf } from '@/contract/contract.mocks.js'
import {
	audiencesOf,
	contractDocument,
	defineContract,
	defineRoute,
	failure,
	serveContract,
} from '@/contract/index.js'

const petExceptions = createExceptions((builder) =>
	builder.module('pet', {
		conflict: [
			'sold',
			'reserved',
		],
		notFound: [
			'unavailable',
		],
	}),
)

const petStatus = z
	.enum([
		'available',
		'sold',
	])
	.meta({
		id: 'PetStatus',
		'x-fallback': 'available',
	})

const pet = z
	.object({
		name: z.string(),
		pet_id: z.string(),
		status: petStatus,
	})
	.meta({
		id: 'Pet',
	})

// ENT-9: the item read and every row of the list carry the same verdicts.
const petRead = pet
	.extend({
		can: z.object({
			buy: z.object({
				allowed: z.boolean(),
				reason: z.string().nullable(),
			}),
		}),
	})
	.meta({
		id: 'PetRead',
	})

const pets = defineRoute({
	audience: 'console',
	method: 'GET',
	mocks: {
		default: {
			data: [],
			meta: {
				limit: 10,
				mode: 'page' as const,
				page: 1,
				total_items: 0,
				total_pages: 0,
			},
		},
	},
	operationId: 'getPets',
	path: 'pets',
	query: QuerySchema({
		pagination: PaginationSchema(),
		status: petStatus.optional(),
	}),
	response: PaginatedResponseSchema(petRead),
	summary: 'List pets',
	tag: 'Pet',
})

const buy = defineRoute({
	audience: 'console',
	can: 'guarded',
	exceptions: [
		petExceptions.sold,
		petExceptions.reserved,
		petExceptions.unavailable,
	],
	impact: 'none',
	method: 'POST',
	mocks: {
		default: {
			name: 'Rex',
			pet_id: 'pet_1',
			status: 'sold',
		},
		missing: petExceptions.unavailable,
		sold: petExceptions.sold,
	},
	operationId: 'postPetsPetIdBuy',
	path: 'pets/{pet_id}:buy',
	pathParameters: z.object({
		pet_id: z.string(),
	}),
	response: pet,
	summary: 'Buy a pet',
	tag: 'Pet',
})

const read = defineRoute({
	audience: 'console',
	method: 'GET',
	mocks: {
		default: {
			can: {
				buy: {
					allowed: true,
					reason: null,
				},
			},
			name: 'Rex',
			pet_id: 'pet_1',
			status: 'available',
		},
	},
	operationId: 'getPetsPetId',
	path: 'pets/{pet_id}',
	pathParameters: z.object({
		pet_id: z.string(),
	}),
	response: petRead,
	summary: 'Read a pet',
	tag: 'Pet',
})

const contract = defineContract({
	routes: [
		pets,
		buy,
		read,
	],
	title: 'Pets',
})

type Json = Record<string, never>

// biome-ignore lint/suspicious/noExplicitAny: the document is plain JSON, read by path.
type Loose = any

const document = contractDocument(contract, 'console') as Loose

describe('contractDocument names what has an id', () => {
	it('publishes each .meta({ id }) as one component, referenced everywhere', () => {
		expect(Object.keys(document.components.schemas)).toEqual([
			'Exception',
			'PaginationMeta',
			'PaginationMetaCursor',
			'PaginationMetaPage',
			'Pet',
			'PetRead',
			'PetStatus',
		])
		expect(document.components.schemas.PetStatus).toEqual({
			enum: [
				'available',
				'sold',
			],
			type: 'string',
			'x-fallback': 'available',
		})

		const list = document.paths['/api/v1/console/pets'].get
		const status = list.parameters.find(
			(parameter: Json) => parameter.name === 'status',
		)

		expect(status.schema).toEqual({
			$ref: '#/components/schemas/PetStatus',
		})
		expect(
			list.responses[200].content['application/json'].schema.properties.data,
		).toEqual({
			items: {
				$ref: '#/components/schemas/PetRead',
			},
			type: 'array',
		})
		expect(
			list.responses[200].content['application/json'].schema.properties.meta,
		).toEqual({
			$ref: '#/components/schemas/PaginationMeta',
		})
		expect(document.components.schemas.PaginationMeta).toEqual({
			discriminator: {
				mapping: {
					cursor: '#/components/schemas/PaginationMetaCursor',
					page: '#/components/schemas/PaginationMetaPage',
				},
				propertyName: 'mode',
			},
			oneOf: [
				{
					$ref: '#/components/schemas/PaginationMetaPage',
				},
				{
					$ref: '#/components/schemas/PaginationMetaCursor',
				},
			],
		})
		expect(
			document.paths['/api/v1/console/pets/{pet_id}:buy'].post.responses[200]
				.content['application/json'].schema,
		).toEqual({
			$ref: '#/components/schemas/Pet',
		})
	})
})

describe('contractDocument errors', () => {
	const errorSchema = (codes: string[]) => ({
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
				},
				required: [
					'code',
				],
			},
		],
	})
	const errorsOf = (path: string, method: string) => {
		const responses = document.paths[path][method].responses

		return Object.fromEntries(
			Object.entries(responses as Record<string, Loose>)
				.filter(([status]) => Number(status) >= 400)
				.map(([status, response]) => [
					status,
					response.content['application/json'].schema,
				]),
		)
	}

	it('publishes each declared status as Exception narrowed to its codes', () => {
		expect(errorsOf('/api/v1/console/pets/{pet_id}:buy', 'post')).toEqual({
			400: errorSchema([
				'validation.invalid_payload',
			]),
			404: errorSchema([
				'pet.unavailable',
			]),
			409: errorSchema([
				'pet.sold',
				'pet.reserved',
			]),
		})
	})

	it('publishes the 400 every route answers, exceptions declared or not', () => {
		expect(errorsOf('/api/v1/console/pets', 'get')).toEqual({
			400: errorSchema([
				'validation.invalid_payload',
			]),
		})
	})

	it('refuses a failure mock whose code the route does not declare', () => {
		expect(() =>
			defineRoute({
				...buy,
				mocks: {
					default: buy.mocks.default,
					gone: failure(409, 'pet.gone', 'Gone'),
				},
			}),
		).toThrow(
			/› gone answers 409 'pet\.gone', and the route's `exceptions` do not declare it/,
		)
	})

	it('refuses a declared code answered at another status', () => {
		expect(() =>
			defineRoute({
				...buy,
				mocks: {
					default: buy.mocks.default,
					sold: failure(422, 'pet.sold', 'Already sold'),
				},
			}),
		).toThrow(/answers 422 'pet\.sold'/)
	})

	it('takes the 400 validation.invalid_payload on any route that declares', () => {
		expect(() =>
			defineRoute({
				...buy,
				mocks: {
					default: buy.mocks.default,
					invalid: failure(400, 'validation.invalid_payload', 'Bad'),
				},
			}),
		).not.toThrow()
	})

	it('refuses an entry of exceptions that is not a catalogue class', () => {
		expect(() =>
			defineRoute({
				...buy,
				exceptions: [
					'pet.sold' as never,
				],
				mocks: {
					default: buy.mocks.default,
				},
			}),
		).toThrow(/`exceptions` lists catalogue classes/)
	})

	it('refuses a business code on a route that declares no exceptions', () => {
		expect(() =>
			defineRoute({
				...pets,
				mocks: {
					default: pets.mocks.default,
					sold: failure(409, 'pet.sold', 'Already sold'),
				},
			}),
		).toThrow(
			/› sold answers 409 'pet\.sold', and the route's `exceptions` do not declare it — it declares 400 validation\.invalid_payload/,
		)
	})

	it.each([
		[
			500,
			'pet.lost',
		],
		[
			422,
			'validation.mismatch',
		],
		[
			409,
			'CONFLICT',
		],
	])(
		'refuses %i %s undeclared: a domain 5xx, a validation code other than the 400, a category below 500',
		(status, code) => {
			expect(() =>
				defineRoute({
					...pets,
					mocks: {
						default: pets.mocks.default,
						failing: failure(status, code, 'Refused'),
					},
				}),
			).toThrow(
				new RegExp(`answers ${status} '${code.replace('.', '\\.')}'`, 'u'),
			)
		},
	)

	it("takes a library's own code and a 5xx on a route that declares nothing", () => {
		expect(() =>
			defineRoute({
				...pets,
				mocks: {
					default: pets.mocks.default,
					denied: failure(403, 'access.forbidden', 'Not allowed'),
					error: failure(500, 'INTERNAL_SERVER_ERROR', 'Failed'),
					expired: failure(401, 'oauth.invalid_grant', 'Expired'),
					limited: failure(429, 'rate_limit.exceeded', 'Too many'),
				},
			}),
		).not.toThrow()
	})
})

describe('serveContract answers only declared failures', () => {
	let server: Server | undefined

	afterEach(async () => {
		await new Promise((resolve) => {
			if (server) {
				server.close(resolve)
			} else {
				resolve(undefined)
			}
		})
		server = undefined
	})

	it('says so when a function mock fails with a code the route does not declare', async () => {
		const undeclared = defineContract({
			routes: [
				defineRoute({
					...buy,
					mocks: {
						default: () => failure(409, 'pet.gone', 'Gone'),
					},
				}),
				read,
			],
			title: 'Pets',
		})

		server = await serveContract(undeclared, {
			port: 0,
		})

		const port = (server.address() as AddressInfo).port
		const response = await fetch(
			`http://127.0.0.1:${port}/api/v1/console/pets/pet_1:buy`,
			{
				method: 'POST',
			},
		)
		const body = (await response.json()) as {
			code: string
			message: string
		}

		expect(response.status).toBe(500)
		expect(body.code).toBe('contract.undeclared_failure')
		expect(body.message).toContain("answers 409 'pet.gone'")
	})

	it('says so on a route that declares no exceptions at all', async () => {
		const undeclared = defineContract({
			routes: [
				defineRoute({
					...pets,
					mocks: {
						default: () => failure(409, 'pet.sold', 'Already sold'),
					},
				}),
			],
			title: 'Pets',
		})

		server = await serveContract(undeclared, {
			port: 0,
		})

		const port = (server.address() as AddressInfo).port
		const response = await fetch(`http://127.0.0.1:${port}/api/v1/console/pets`)
		const body = (await response.json()) as {
			code: string
			message: string
		}

		expect(response.status).toBe(500)
		expect(body.code).toBe('contract.undeclared_failure')
		expect(body.message).toContain("answers 409 'pet.sold'")
	})
})

describe('contractDocument pagination', () => {
	it('publishes x-pagination on a list that takes and answers a cursor', () => {
		expect(document.paths['/api/v1/console/pets'].get['x-pagination']).toEqual({
			cursor: 'next_cursor',
			items: 'data',
			mode: 'cursor',
		})
	})

	it('publishes none on a list paged by number only, nor on a read', () => {
		const byPage = contractDocument(
			defineContract({
				routes: [
					defineRoute({
						...pets,
						mocks: {
							default: {
								data: [],
								meta: {
									limit: 10,
									page: 1,
									total_items: 0,
									total_pages: 0,
								},
							},
						},
						query: QuerySchema({
							pagination: PagePaginationSchema(),
						}),
						response: PagePaginatedResponseSchema(pet),
					}),
				],
				title: 'Pets',
			}),
			'console',
		) as Loose

		expect(byPage.paths['/api/v1/console/pets'].get).not.toHaveProperty(
			'x-pagination',
		)
		expect(
			document.paths['/api/v1/console/pets/{pet_id}'].get,
		).not.toHaveProperty('x-pagination')
	})
})

describe('audiences declared ahead of their routes', () => {
	const declared = defineContract({
		audiences: [
			'webhooks',
		],
		routes: [
			pets,
		],
		title: 'Pets',
	})

	it('lists a declared audience beside those its routes serve, once and sorted', () => {
		expect(audiencesOf(declared)).toEqual([
			'console',
			'webhooks',
		])
		expect(
			audiencesOf(
				defineContract({
					audiences: [
						'console',
					],
					routes: [
						pets,
					],
					title: 'Pets',
				}),
			),
		).toEqual([
			'console',
		])
	})

	it('writes a document with no operation for an audience with no route yet', () => {
		const document = contractDocument(declared, 'webhooks') as Loose

		expect(document.info.title).toBe('Pets · webhooks')
		expect(document.paths).toEqual({})
	})

	it('refuses an audience that is no path segment', () => {
		expect(() =>
			defineContract({
				audiences: [
					'Web Hooks',
				],
				routes: [],
				title: 'Pets',
			}),
		).toThrow("audience 'Web Hooks' is no path segment")
	})

	it('keeps a contract without declared audiences as it was', () => {
		expect(
			defineContract({
				routes: [
					pets,
				],
				title: 'Pets',
			}),
		).not.toHaveProperty('audiences')
	})
})

describe('contractDocument · the request language', () => {
	const walker = defineRoute({
		audience: 'member',
		method: 'GET',
		mocks: {
			default: {
				name: 'Rex',
				pet_id: 'pet_1',
				status: 'available',
			},
		},
		operationId: 'getWalkerPet',
		path: 'pets/{pet_id}',
		pathParameters: z.object({
			pet_id: z.string(),
		}),
		response: pet,
		summary: 'Read a pet as its walker',
		tag: 'Pet',
	})
	const localized = defineContract({
		locales: [
			'pt_BR',
			'en',
		],
		routes: [
			pets,
			buy,
			read,
			walker,
		],
		title: 'Pets',
	})

	it('states the optional x-locale header, enum the locales, on every operation of every audience', () => {
		for (const audience of audiencesOf(localized)) {
			const operations = Object.values(
				(contractDocument(localized, audience) as Loose).paths,
			).flatMap((item) => Object.values(item as Loose)) as Loose[]

			expect(operations.length).toBeGreaterThan(0)

			for (const operation of operations) {
				expect(
					operation.parameters.filter(
						(parameter: Loose) => parameter.name === 'x-locale',
					),
				).toEqual([
					expect.objectContaining({
						in: 'header',
						required: false,
						schema: {
							enum: [
								'pt-br',
								'en',
							],
							type: 'string',
						},
					}),
				])
				expect(
					operation.responses['400'].content['application/json'].schema.allOf[1]
						.properties.code.enum,
				).toEqual([
					'validation.invalid_payload',
					'request.locale_unsupported',
				])
				expect(
					operation.responses['400'].content['application/json'].schema.allOf[1]
						.properties.locales,
				).toMatchObject({
					items: {
						type: 'string',
					},
					type: 'array',
				})
			}
		}
	})

	it('keeps the locales on the contract, normalized', () => {
		expect(localized.locales).toEqual([
			'pt-br',
			'en',
		])
	})

	it('states no language header on a contract without locales', () => {
		const operation = document.paths['/api/v1/console/pets'].get

		expect(JSON.stringify(operation)).not.toContain('x-locale')
		expect(
			operation.responses['400'].content['application/json'].schema.allOf[1]
				.properties.code.enum,
		).toEqual([
			'validation.invalid_payload',
		])
	})
})

describe('contractDocument — the refusals that carry more than Exception', () => {
	const throttled = createExceptions((builder) =>
		builder.module('pet', {
			tooManyRequests: [
				'too_many_visits',
			],
		}),
	)
	const organizationSetup = z
		.object({
			kind: z.literal('organization_setup'),
		})
		.meta({
			id: 'OrganizationSetupRequiredAction',
		})
	const pendingSteps = z.array(organizationSetup).meta({
		id: 'OrganizationRequiredActions',
	})
	const routes = [
		defineRoute({
			audience: 'console',
			exceptions: [
				throttled.tooManyVisits,
			],
			method: 'GET',
			operationId: 'listPets',
			path: 'pets',
			response: z.object({
				name: z.string(),
			}),
			summary: 'List pets',
			tag: 'Pet',
		}),
		defineRoute({
			allowRequiredActions: true,
			audience: 'console',
			method: 'GET',
			operationId: 'getProfile',
			path: 'profile',
			response: z.object({
				name: z.string(),
			}),
			summary: 'Get the profile',
			tag: 'Profile',
		}),
		defineRoute({
			allowRequiredActions: [
				'organization_setup',
			],
			audience: 'console',
			impact: 'none',
			method: 'POST',
			operationId: 'completeOrganizationSetup',
			path: 'organization:complete-setup',
			response: z.object({
				name: z.string(),
			}),
			status: 201,
			summary: 'Finish the setup',
			tag: 'Organization',
		}),
		defineRoute({
			audience: 'auth',
			method: 'GET',
			operationId: 'getSession',
			path: 'session',
			response: z.object({
				name: z.string(),
			}),
			summary: 'Get the session',
			tag: 'Session',
		}),
	]
	const contract = defineContract({
		requiredActions: {
			audiences: [
				'console',
			],
			schema: pendingSteps,
		},
		routes,
		title: 'Pets',
	})
	type Doc = {
		components: {
			schemas: Record<string, unknown>
		}
		paths: Record<
			string,
			Record<
				string,
				{
					responses: Record<
						string,
						{
							content: {
								'application/json': {
									schema: unknown
								}
							}
						}
					>
				}
			>
		>
	}
	const consoleDocument = contractDocument(
		contract,
		'console',
	) as unknown as Doc
	const errorOf = (doc: Doc, path: string, method: string, status: number) =>
		doc.paths[path]?.[method]?.responses[status]?.content['application/json']
			.schema

	it('publishes every 429 as RetryAfterException, with retry_after and retry_at', () => {
		expect(
			errorOf(consoleDocument, '/api/v1/console/pets', 'get', 429),
		).toEqual({
			allOf: [
				{
					$ref: '#/components/schemas/RetryAfterException',
				},
				{
					properties: {
						code: {
							enum: [
								'pet.too_many_visits',
							],
							type: 'string',
						},
					},
					required: [
						'code',
					],
				},
			],
		})
		expect(
			consoleDocument.components.schemas.RetryAfterException,
		).toMatchObject({
			allOf: [
				{
					$ref: '#/components/schemas/Exception',
				},
				{
					required: [
						'retry_after',
						'retry_at',
					],
				},
			],
		})
	})

	it('publishes 403 access.required_action as RequiredActionException on the routes a pending step blocks', () => {
		expect(
			errorOf(consoleDocument, '/api/v1/console/pets', 'get', 403),
		).toEqual({
			$ref: '#/components/schemas/RequiredActionException',
		})
		expect(
			consoleDocument.components.schemas.RequiredActionException,
		).toMatchObject({
			allOf: [
				{
					$ref: '#/components/schemas/Exception',
				},
				{
					properties: {
						required_actions: {
							$ref: '#/components/schemas/OrganizationRequiredActions',
						},
					},
				},
			],
		})
		expect(consoleDocument.components.schemas).toHaveProperty(
			'OrganizationSetupRequiredAction',
		)
	})

	it('leaves the refusal out of a route that runs while every kind is pending, and of another audience', () => {
		expect(
			errorOf(consoleDocument, '/api/v1/console/profile', 'get', 403),
		).toBeUndefined()
		expect(
			errorOf(
				consoleDocument,
				'/api/v1/console/organization:complete-setup',
				'post',
				403,
			),
		).toBeUndefined()

		const auth = contractDocument(contract, 'auth') as unknown as Doc

		expect(errorOf(auth, '/api/v1/auth/session', 'get', 403)).toBeUndefined()
		expect(auth.components.schemas).not.toHaveProperty(
			'RequiredActionException',
		)
	})
})

describe('the refusals that carry more than Exception, declared and mocked', () => {
	let server: Server | undefined

	afterEach(async () => {
		await new Promise((resolve) => {
			if (server) {
				server.close(resolve)
			} else {
				resolve(undefined)
			}
		})
		server = undefined
	})

	const tooMany = createExceptions((builder) =>
		builder.module('pet', {
			tooManyRequests: [
				'too_many_visits',
			],
		}),
	)

	it('declares RequiredActionError in exceptions: the route loads and publishes RequiredActionException', () => {
		const route = defineRoute({
			audience: 'console',
			exceptions: [
				RequiredActionError,
			],
			method: 'GET',
			operationId: 'listPets',
			path: 'pets',
			response: z.object({
				name: z.string(),
			}),
			summary: 'List pets',
			tag: 'Pet',
		})
		const document = contractDocument(
			defineContract({
				routes: [
					route,
				],
				title: 'Pets',
			}),
			'console',
		) as unknown as {
			components: {
				schemas: Record<string, unknown>
			}
		}

		expect(document.components.schemas).toHaveProperty(
			'RequiredActionException',
		)
		expect(failureOf(RequiredActionError)).toMatchObject({
			code: 'access.required_action',
			metadata: {
				required_actions: [
					{
						kind: 'required_action',
					},
				],
			},
			statusCode: 403,
		})
	})

	it('answers a mocked 429 with retry_after and retry_at, as RetryAfterException says', async () => {
		const contract = defineContract({
			routes: [
				defineRoute({
					audience: 'console',
					exceptions: [
						tooMany.tooManyVisits,
					],
					method: 'GET',
					mocks: {
						default: () =>
							failure(429, 'pet.too_many_visits', 'Too many visits'),
					},
					operationId: 'listPets',
					path: 'pets',
					response: z.object({
						name: z.string(),
					}),
					summary: 'List pets',
					tag: 'Pet',
				}),
			],
			title: 'Pets',
		})

		server = await serveContract(contract, {
			port: 0,
		})

		const port = (server.address() as AddressInfo).port
		const before = Date.now()
		const response = await fetch(`http://127.0.0.1:${port}/api/v1/console/pets`)
		const body = (await response.json()) as {
			code: string
			retry_after: number
			retry_at: string
		}

		expect(response.status).toBe(429)
		expect(body.code).toBe('pet.too_many_visits')
		expect(body.retry_after).toBe(60)
		expect(Date.parse(body.retry_at)).toBeGreaterThanOrEqual(before + 59_000)
	})
})
