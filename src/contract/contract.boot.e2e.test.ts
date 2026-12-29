import 'reflect-metadata'

import type { INestApplication } from '@nestjs/common'
import { Body, Module, Param, Query, SetMetadata } from '@nestjs/common'
import { compileErrors, validate } from '@readme/openapi-parser'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { Server } from '@/server.factory.js'

import {
	contractDocument,
	defineContract,
	defineRoute,
	diffContract,
} from '@/contract/index.js'
import { Controller } from '@/decorators/controller.decorator.js'
import { Route } from '@/decorators/route.decorator.js'

const invitation = z.object({
	accepted_at: z.string().nullable(),
	email: z.string(),
	invitation_id: z.string(),
	role: z.enum([
		'admin',
		'member',
	]),
})
const page = z.object({
	data: z.array(invitation),
})
const listQuery = z.object({
	status: z.string().optional(),
})
const inviteBody = z.object({
	email: z.string().email(),
	role: invitation.shape.role,
})
const idPathParameters = z.object({
	invitation_id: z.string(),
})

const contract = defineContract({
	routes: [
		defineRoute({
			audience: 'console',
			method: 'GET',
			mocks: {
				default: {
					data: [],
				},
			},
			operationId: 'getInvitations',
			path: 'invitations',
			query: listQuery,
			response: page,
			summary: 'List',
			tag: 'Invitation',
		}),
		defineRoute({
			audience: 'console',
			body: inviteBody,
			method: 'POST',
			mocks: {
				default: {
					accepted_at: null,
					email: 'a@acme.test',
					invitation_id: 'inv_1',
					role: 'member',
				},
			},
			operationId: 'postInvitations',
			path: 'invitations',
			response: invitation,
			status: 201,
			summary: 'Invite',
			tag: 'Invitation',
		}),
		defineRoute({
			audience: 'console',
			can: 'none',
			impact: 'none',
			method: 'POST',
			mocks: {},
			operationId: 'postInvitationsInvitationIdRevoke',
			path: 'invitations/{invitation_id}:revoke',
			pathParameters: idPathParameters,
			summary: 'Revoke',
			tag: 'Invitation',
		}),
	],
	title: 'Boot',
})

@Controller({
	prefix: 'console',
	tag: 'Invitation',
})
class InvitationController {
	@Route({
		description: 'List',
		method: 'GET',
		parameters: {
			query: listQuery,
		},
		path: 'invitations',
		responses: {
			200: page,
		},
		summary: 'List',
	})
	list(@Query() _query: unknown) {
		return {
			data: [],
		}
	}

	@Route({
		description: 'Invite',
		method: 'POST',
		parameters: {
			body: inviteBody,
		},
		path: 'invitations',
		responses: {
			201: invitation,
		},
		summary: 'Invite',
	})
	invite(@Body() body: z.infer<typeof inviteBody>) {
		return body
	}

	@Route({
		description: 'Revoke',
		method: 'POST',
		parameters: {
			pathParameters: idPathParameters,
		},
		path: 'invitations/:invitation_id::revoke',
		responses: {
			204: {
				description: 'Revoked',
			},
		},
		summary: 'Revoke',
	})
	revoke(@Param('invitation_id') _id: string) {}
}

@Module({
	controllers: [
		InvitationController,
	],
})
class ContractModule {}

describe('diffContract against the real document', () => {
	let app: INestApplication | undefined

	afterEach(async () => {
		await app?.close()
		app = undefined
	})

	it('finds nothing between a Nest API and the contract it implements', async () => {
		app = await Server.create(ContractModule, {
			description: 'd',
			port: 0,
			projects: [
				{
					name: 'console',
					prefix: 'console',
					title: 'Console',
				},
			],
			title: 'Boot',
		})

		const url = await app.getUrl()
		const real = (await (
			await fetch(`${url.replace('[::1]', 'localhost')}/api/v1/console/openapi`)
		).json()) as Record<string, unknown>

		expect(
			diffContract(contract, {
				console: real,
			}),
		).toEqual([])

		// The document the API serves is 3.1, and a 3.1 validator takes it whole.
		const result = await validate(structuredClone(real) as never)

		expect(real.openapi).toBe('3.1.0')
		expect(result.valid ? '' : compileErrors(result)).toBe('')
		expect(JSON.stringify(real)).not.toContain('"nullable"')
	})
})

/**
 * A field called `title` used to vanish before the comparison: the printer
 * dropped prose at every depth, field names included, so this API diffed empty
 * while it answered a number where the frontend expects text.
 */
describe('diffContract, a field the printer used to drop', () => {
	let app: INestApplication | undefined

	afterEach(async () => {
		await app?.close()
		app = undefined
	})

	async function publish(title: z.ZodType) {
		const item = z.object({
			id: z.string(),
			title,
		})

		@Controller({
			prefix: 'console',
			tag: 'Item',
		})
		class ItemController {
			@Route({
				description: 'List',
				method: 'GET',
				path: 'items',
				responses: {
					200: item,
				},
				summary: 'List',
			})
			list() {
				return {
					id: '1',
					title: 7,
				}
			}
		}

		@Module({
			controllers: [
				ItemController,
			],
		})
		class ItemModule {}

		app = await Server.create(ItemModule, {
			description: 'd',
			port: 0,
			projects: [
				{
					name: 'console',
					prefix: 'console',
					title: 'Console',
				},
			],
			title: 'Boot',
		})

		const url = await app.getUrl()

		return (await (
			await fetch(`${url.replace('[::1]', 'localhost')}/api/v1/console/openapi`)
		).json()) as Record<string, unknown>
	}

	it('reports title: number against title: string', async () => {
		const real = await publish(z.number())
		const items = defineContract({
			routes: [
				defineRoute({
					audience: 'console',
					method: 'GET',
					mocks: {
						default: {
							id: '1',
							title: 'x',
						},
					},
					operationId: 'getItems',
					path: 'items',
					response: z.object({
						id: z.string(),
						title: z.string(),
					}),
					summary: 'List',
					tag: 'Item',
				}),
			],
			title: 'Boot',
		})

		expect(
			diffContract(items, {
				console: real,
			}),
		).toEqual([
			{
				audience: 'console',
				operation: 'GET /items',
				problem: 'response',
			},
		])
	})
})

/**
 * Parameters are compared by schema now, so the two sides have to publish the
 * same one: this is the real `@Route` against the contract's document, not a
 * document compared with itself.
 */
describe('diffContract, parameters through the real decorators', () => {
	let app: INestApplication | undefined

	afterEach(async () => {
		await app?.close()
		app = undefined
	})

	it('finds nothing on a query and a path of every common kind', async () => {
		const query = z.object({
			page: z.coerce.number().default(1),
			status: z
				.enum([
					'open',
					'paid',
				])
				.optional(),
			term: z.string().optional(),
		})
		const pathParameters = z.object({
			order_id: z.uuid(),
		})
		const headers = z.object({
			'idempotency-key': z.string(),
		})
		const order = z.object({
			order_id: z.string(),
		})

		@Controller({
			path: 'orders',
			prefix: 'console',
			tag: 'Order',
		})
		class OrderController {
			@Route({
				description: 'Get',
				method: 'GET',
				parameters: {
					headers,
					pathParameters,
					query,
				},
				path: ':order_id',
				responses: {
					200: order,
				},
				summary: 'Get',
			})
			get() {
				return {
					order_id: '1',
				}
			}
		}

		@Module({
			controllers: [
				OrderController,
			],
		})
		class OrderModule {}

		app = await Server.create(OrderModule, {
			description: 'd',
			port: 0,
			projects: [
				{
					name: 'console',
					prefix: 'console',
					title: 'Console',
				},
			],
			title: 'Boot',
		})

		const url = await app.getUrl()
		const real = (await (
			await fetch(`${url.replace('[::1]', 'localhost')}/api/v1/console/openapi`)
		).json()) as Record<string, unknown>

		expect(
			diffContract(
				defineContract({
					routes: [
						defineRoute({
							audience: 'console',
							headers,
							method: 'GET',
							mocks: {
								default: {
									order_id: '1',
								},
							},
							operationId: 'getOrdersOrderId',
							path: 'orders/{order_id}',
							pathParameters,
							query,
							response: order,
							summary: 'Get',
							tag: 'Order',
						}),
					],
					title: 'Boot',
				}),
				{
					console: real,
				},
			),
		).toEqual([])
	})
})

/**
 * A schema with `.meta({ id })` is a component on both sides now, so the two
 * documents have to agree on the names as well as on the shapes: the server's
 * `@Route` and the contract's document name them through one `toJsonSchema`.
 */
describe('diffContract, named schemas through the real decorators', () => {
	let app: INestApplication | undefined

	afterEach(async () => {
		await app?.close()
		app = undefined
	})

	const kind = z
		.enum([
			'cat',
			'dog',
		])
		.meta({
			id: 'BootPetKind',
		})
	const pet = z
		.object({
			kind,
			legs: z.number().default(4),
			name: z.string(),
		})
		.meta({
			id: 'BootPet',
		})
	const adoption = z
		.discriminatedUnion('state', [
			z.object({
				state: z.literal('open'),
			}),
			z.object({
				closed_at: z.string(),
				state: z.literal('closed'),
			}),
		])
		.meta({
			id: 'BootAdoption',
		})
	const answer = z.object({
		adoption,
		pet,
	})
	const listQuery = z.object({
		kind: kind.optional(),
	})
	const contractOf = (answered: z.ZodType) =>
		defineContract({
			routes: [
				defineRoute({
					audience: 'console',
					body: pet,
					method: 'POST',
					mocks: {
						default: {
							adoption: {
								state: 'open',
							},
							pet: {
								kind: 'cat',
								legs: 4,
								name: 'Mia',
							},
						},
					},
					operationId: 'postPets',
					path: 'pets',
					response: z.object({
						adoption,
						pet: answered,
					}),
					status: 201,
					summary: 'Adopt',
					tag: 'Pet',
				}),
				defineRoute({
					audience: 'console',
					method: 'GET',
					mocks: {
						default: {
							data: [],
						},
					},
					operationId: 'getPets',
					path: 'pets',
					query: listQuery,
					response: z.object({
						data: z.array(answered),
					}),
					summary: 'List',
					tag: 'Pet',
				}),
			],
			title: 'Boot',
		})

	async function boot() {
		@Controller({
			path: 'pets',
			prefix: 'console',
			tag: 'Pet',
		})
		class PetController {
			@Route({
				description: 'Adopt',
				method: 'POST',
				parameters: {
					body: pet,
				},
				responses: {
					201: answer,
				},
				summary: 'Adopt',
			})
			adopt() {
				return {}
			}

			@Route({
				description: 'List',
				method: 'GET',
				parameters: {
					query: listQuery,
				},
				responses: {
					200: z.object({
						data: z.array(pet),
					}),
				},
				summary: 'List',
			})
			list() {
				return {
					data: [],
				}
			}
		}

		@Module({
			controllers: [
				PetController,
			],
		})
		class PetModule {}

		app = await Server.create(PetModule, {
			description: 'd',
			port: 0,
			projects: [
				{
					name: 'console',
					prefix: 'console',
					title: 'Console',
				},
			],
			title: 'Boot',
		})

		const url = await app.getUrl()

		return (await (
			await fetch(`${url.replace('[::1]', 'localhost')}/api/v1/console/openapi`)
		).json()) as {
			components: {
				schemas: Record<string, unknown>
			}
		}
	}

	it('publishes the same components on both sides and finds no drift', async () => {
		const real = await boot()
		const contract = contractOf(pet)
		const expected = contractDocument(contract, 'console').components.schemas

		expect(Object.keys(expected)).toEqual([
			'BootAdoption',
			'BootAdoptionClosed',
			'BootAdoptionOpen',
			'BootPet',
			'BootPetInput',
			'BootPetKind',
			'Exception',
		])
		expect(Object.keys(real.components.schemas).sort()).toEqual(
			Object.keys(expected),
		)

		for (const [name, schema] of Object.entries(expected)) {
			expect(real.components.schemas[name], name).toEqual(schema)
		}

		expect(
			diffContract(contract, {
				console: real as Record<string, unknown>,
			}),
		).toEqual([])
	})

	it('still sees a drift behind a $ref', async () => {
		const real = await boot()
		const otherPet = z
			.object({
				kind,
				legs: z.number().default(4),
				name: z.string(),
				nickname: z.string(),
			})
			.meta({
				id: 'BootPet',
			})

		expect(
			diffContract(contractOf(otherPet), {
				console: real as Record<string, unknown>,
			}),
		).toEqual([
			{
				audience: 'console',
				operation: 'GET /pets',
				problem: 'response',
			},
			{
				audience: 'console',
				operation: 'POST /pets',
				problem: 'response',
			},
		])
	})
})

/**
 * The served document keeps each response once, in `components.responses`, and
 * the contract's holds it in the operation: the code of the 403 is read on
 * both sides after the reference.
 */
describe('diffContract, a route a visitor enters too, through the real decorators', () => {
	let app: INestApplication | undefined

	afterEach(async () => {
		await app?.close()
		app = undefined
	})

	class AuthGuard {
		canActivate() {
			return true
		}
	}

	const spot = z.object({
		name: z.string(),
	})
	const optional = defineContract({
		access: {
			console: {
				permissions: 'console',
			},
		},
		routes: [
			defineRoute({
				audience: 'console',
				method: 'GET',
				mocks: {
					default: {
						name: 'Praia',
					},
				},
				operationId: 'getSpot',
				optionalAuth: true,
				path: 'spot',
				response: spot,
				summary: 'Read',
				tag: 'Spot',
			}),
		],
		title: 'Boot',
	})

	async function serve(permission: MethodDecorator) {
		@Controller({
			prefix: 'console',
			tag: 'Spot',
		})
		class SpotController {
			@SetMetadata('access:optional-auth', true)
			@SetMetadata('__guards__', [
				AuthGuard,
			])
			@permission
			@Route({
				description: 'Read',
				method: 'GET',
				path: 'spot',
				responses: {
					200: spot,
				},
				summary: 'Read',
			})
			read() {
				return {
					name: 'Praia',
				}
			}
		}

		@Module({
			controllers: [
				SpotController,
			],
			// What `AccessModule` registers: without it no guard publishes a refusal.
			providers: [
				{
					provide: Symbol('ACCESS_OPTIONS'),
					useValue: {},
				},
			],
		})
		class SpotModule {}

		app = await Server.create(SpotModule, {
			description: 'd',
			port: 0,
			projects: [
				{
					name: 'console',
					prefix: 'console',
					title: 'Console',
				},
			],
			title: 'Boot',
		})

		const url = await app.getUrl()

		return (await (
			await fetch(`${url.replace('[::1]', 'localhost')}/api/v1/console/openapi`)
		).json()) as {
			paths: Record<
				string,
				Record<
					string,
					{
						responses: Record<string, unknown>
					}
				>
			>
		}
	}

	it('finds nothing when the served route holds the permission, its 403 a reference', async () => {
		const real = await serve(
			SetMetadata('access:acl', {
				permissions: [
					'console:spot.read',
				],
			}),
		)

		expect(
			Object.values(real.paths).map(({ get }) => get?.responses['403']),
		).toEqual([
			{
				$ref: expect.stringMatching(/^#\/components\/responses\//u),
			},
		])
		expect(
			diffContract(optional, {
				console: real,
			}),
		).toEqual([])
	})

	it('reports the access when the served route holds none', async () => {
		const real = await serve(() => undefined)

		expect(
			diffContract(optional, {
				console: real,
			}),
		).toEqual([
			{
				audience: 'console',
				operation: 'GET /spot',
				problem: 'access',
			},
		])
	})
})
