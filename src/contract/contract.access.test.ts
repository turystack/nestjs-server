import { ForbiddenError } from '@turystack/exceptions'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import type { ContractRouteInput } from '@/contract/contract.types.js'
import {
	contractDocument,
	defineContract,
	defineRoute,
	diffContract,
	scenarioTags,
	serveContract,
} from '@/contract/index.js'

const access = {
	auth: {
		public: true,
	},
	console: {
		clients: [
			'console',
		],
		permissions: 'console',
	},
	webhooks: {
		public: true,
	},
} as const

class OutOfScope extends ForbiddenError {
	static readonly code = 'iam.workspace_out_of_scope'

	constructor() {
		super('Out of scope', undefined, OutOfScope.code)
	}
}

const response = z.object({
	name: z.string().meta({
		example: 'Ana',
	}),
})

const route = (
	input: Partial<ContractRouteInput<typeof response, z.ZodType>> = {},
) =>
	defineRoute({
		audience: 'console',
		method: 'GET',
		operationId: 'getThing',
		path: 'thing',
		response,
		summary: 'Read',
		tag: 'Thing',
		...input,
	})

type Operation = {
	responses: Record<string, unknown>
	security?: unknown
	'x-access'?: string
}

const contractOf = (
	declared: ReturnType<typeof route>,
	rest: Partial<Parameters<typeof defineContract>[0]> = {},
) =>
	defineContract({
		access,
		routes: [
			declared,
		],
		title: 'Access',
		...rest,
	})

function published(contract: ReturnType<typeof contractOf>) {
	const audience = contract.routes[0]?.audience as string
	const document = contractDocument(contract, audience) as unknown as {
		components: {
			securitySchemes?: unknown
		}
		paths: Record<string, Record<string, Operation>>
	}
	const operation = Object.values(
		Object.values(document.paths)[0] as Record<string, Operation>,
	)[0] as Operation

	return {
		codes: (status: number) =>
			[
				...JSON.stringify(operation.responses[status] ?? '').matchAll(
					/"enum":\[([^\]]*)\]/gu,
				),
			].flatMap(([, list]) => JSON.parse(`[${list}]`) as string[]),
		document,
		operation,
	}
}

describe('the access of a contract', () => {
	it('declares 401, 403 and security on a route of a signed-in audience', () => {
		const { codes, document, operation } = published(contractOf(route()))

		expect(codes(401)).toEqual([
			'access.unauthorized',
		])
		expect(codes(403)).toEqual([
			'access.forbidden',
		])
		expect(operation.security).toEqual([
			{
				bearer: [],
			},
		])
		expect(operation['x-access']).toBe('permission')
		expect(document.components.securitySchemes).toEqual({
			bearer: {
				bearerFormat: 'JWT',
				scheme: 'bearer',
				type: 'http',
			},
		})
	})

	it.each([
		[
			'of a public audience',
			route({
				audience: 'auth',
			}),
		],
		[
			'that says it is public',
			route({
				access: 'public',
			}),
		],
	])('declares none of them on a route %s', (_case, declared) => {
		const { document, operation } = published(contractOf(declared))

		expect(operation.responses).not.toHaveProperty('401')
		expect(operation.responses).not.toHaveProperty('403')
		expect(operation).not.toHaveProperty('security')
		expect(document.components).not.toHaveProperty('securitySchemes')
	})

	it('declares the 401 alone on a route that requires only a session', () => {
		const { codes, operation } = published(
			contractOf(
				route({
					access: 'session',
				}),
			),
		)

		expect(codes(401)).toEqual([
			'access.unauthorized',
		])
		expect(operation.responses).not.toHaveProperty('403')
	})

	it("adds to the route's own codes, each once", () => {
		const { codes } = published(
			contractOf(
				route({
					exceptions: [
						OutOfScope,
					],
				}),
			),
		)

		expect(codes(403)).toEqual([
			'access.forbidden',
			'iam.workspace_out_of_scope',
		])
	})

	it('declares the pending step beside them, only where a permission is held', () => {
		const requiredActions = {
			audiences: [
				'console',
			],
			schema: z.array(
				z.object({
					kind: z.literal('profile_setup'),
				}),
			),
		}
		const guarded = published(
			contractOf(route(), {
				requiredActions,
			}),
		)
		const others = (
			[
				'public',
				'session',
			] as const
		).map((declared) =>
			published(
				contractOf(
					route({
						access: declared,
					}),
					{
						requiredActions,
					},
				),
			),
		)

		expect(JSON.stringify(guarded.operation.responses[403])).toContain(
			'RequiredActionException',
		)
		expect(guarded.codes(403)).toEqual([
			'access.forbidden',
		])
		for (const { operation } of others) {
			expect(operation.responses).not.toHaveProperty('403')
		}
	})

	it('derives nothing until it is told who may call each audience', () => {
		const { operation } = published(
			defineContract({
				routes: [
					route(),
				],
				title: 'No access',
			}),
		)

		expect(operation.responses).not.toHaveProperty('401')
		expect(operation).not.toHaveProperty('x-access')
	})

	it('refuses an audience it does not declare', () => {
		expect(() =>
			contractOf(
				route({
					audience: 'backoffice',
				}),
			),
		).toThrow(/does not declare the audience 'backoffice'/u)
	})

	it.each([
		'session',
		'permission',
	] as const)('refuses %s on a public audience', (declared) => {
		expect(() =>
			contractOf(
				route({
					access: declared,
					audience: 'auth',
				}),
			),
		).toThrow(/public audience 'auth'/u)
	})

	it('keeps the `denied` a route declares for itself, whoever may call it', () => {
		class Forbidden extends ForbiddenError {
			static readonly code = 'access.forbidden'

			constructor() {
				super('No', undefined, Forbidden.code)
			}
		}
		const contract = contractOf(
			route({
				access: 'session',
				exceptions: [
					Forbidden,
				],
				mocks: {
					denied: Forbidden,
				},
			}),
		)

		expect(contract.routes[0]?.mocks).toHaveProperty('denied')
		expect(scenarioTags(contract)).toContain('@console.getThing:denied')
	})

	it('gives the Design both refusals and asks no E2E test for them', () => {
		const contract = contractOf(route())

		expect(contract.routes[0]?.mocks).toMatchObject({
			denied: {
				code: 'access.forbidden',
				statusCode: 403,
			},
			unauthorized: {
				code: 'access.unauthorized',
				statusCode: 401,
			},
		})
		expect(scenarioTags(contract)).toEqual([
			'@console.getThing:default',
		])
	})

	it("keeps asking for the `denied` a route's kind derives", () => {
		expect(
			scenarioTags(
				contractOf(
					route({
						kind: 'read',
					}),
				),
			),
		).toEqual([
			'@console.getThing:default',
			'@console.getThing:denied',
		])
	})

	it('drops the `denied` a kind derived on what turns out public', () => {
		const contract = contractOf(
			route({
				audience: 'webhooks',
				kind: 'read',
			}),
		)

		expect(contract.routes[0]?.mocks).not.toHaveProperty('denied')
	})
})

describe('diffContract, who may call a route', () => {
	const documentOf = (declared: ReturnType<typeof route>) =>
		contractDocument(contractOf(declared), 'console') as Record<string, unknown>

	it.each([
		[
			'a permission the API does not check',
			route(),
			route({
				access: 'session',
			}),
		],
		[
			'a public route the API guards',
			route({
				access: 'public',
			}),
			route(),
		],
		[
			'a guarded route the API leaves open',
			route(),
			route({
				access: 'public',
			}),
		],
	])('reports %s', (_case, declared, served) => {
		expect(
			diffContract(contractOf(declared), {
				console: documentOf(served),
			}),
		).toEqual([
			{
				audience: 'console',
				operation: 'GET /thing',
				problem: 'access',
			},
		])
	})

	it('reports a contract nobody told who may call its audiences', () => {
		const contract = defineContract({
			routes: [
				route(),
			],
			title: 'No access',
		})

		expect(
			diffContract(contract, {
				console: documentOf(route()),
			}),
		).toMatchObject([
			{
				problem: 'access',
			},
		])
	})
})

describe('diffContract, the pending step', () => {
	const requiredActions = {
		audiences: [
			'console',
		],
		schema: z.array(
			z.object({
				kind: z.literal('profile_setup'),
			}),
		),
	}
	const differ = (
		declared: Partial<ContractRouteInput<typeof response, z.ZodType>>,
		served: Partial<ContractRouteInput<typeof response, z.ZodType>>,
		steps: typeof requiredActions | undefined = requiredActions,
	) =>
		diffContract(
			contractOf(
				route(declared),
				steps
					? {
							requiredActions: steps,
						}
					: {},
			),
			{
				console: contractDocument(
					contractOf(route(served), {
						requiredActions,
					}),
					'console',
				) as Record<string, unknown>,
			},
		).map(({ problem }) => problem)

	it('agrees when both hold the route, or both free it', () => {
		expect(differ({}, {})).toEqual([])
		expect(
			differ(
				{
					allowRequiredActions: true,
				},
				{
					allowRequiredActions: true,
				},
			),
		).toEqual([])
	})

	it('reports a route freed on one side, or by other kinds', () => {
		expect(
			differ(
				{
					allowRequiredActions: true,
				},
				{},
			),
		).toEqual([
			'access',
		])
		expect(
			differ(
				{},
				{
					allowRequiredActions: [
						'profile_setup',
					],
				},
			),
		).toEqual([
			'access',
		])
	})

	it('reports a contract that names no step the API resolves', () => {
		expect(
			diffContract(contractOf(route()), {
				console: contractDocument(
					contractOf(route(), {
						requiredActions,
					}),
					'console',
				) as Record<string, unknown>,
			}),
		).toMatchObject([
			{
				problem: 'access',
			},
		])
	})

	it('does not judge an audience the contract names no steps for', () => {
		expect(
			differ(
				{},
				{},
				{
					...requiredActions,
					audiences: [
						'auth',
					],
				},
			),
		).toEqual([])
	})
})

describe('the mock server', () => {
	let close: (() => void) | undefined

	afterEach(() => {
		close?.()
	})

	it('answers each refusal as the guard does', async () => {
		const server = await serveContract(contractOf(route()), {
			port: 0,
		})
		close = () => server.close()
		const { port } = server.address() as {
			port: number
		}
		const url = `http://127.0.0.1:${port}`

		for (const [scenario, status, code] of [
			[
				'unauthorized',
				401,
				'access.unauthorized',
			],
			[
				'denied',
				403,
				'access.forbidden',
			],
		]) {
			await fetch(`${url}/__design/scenario`, {
				body: JSON.stringify({
					operationId: 'console.getThing',
					scenario,
				}),
				headers: {
					'content-type': 'application/json',
				},
				method: 'POST',
			})
			const answered = await fetch(`${url}/api/v1/console/thing`)

			expect(answered.status).toBe(status)
			expect(await answered.json()).toMatchObject({
				code,
				status_code: status,
			})
		}
	})
})

describe('a route a visitor enters too', () => {
	const optional = () =>
		contractOf(
			route({
				optionalAuth: true,
			}),
		)
	/** What the real API publishes, changed by one property of the operation. */
	const realOf = (
		contract: ReturnType<typeof contractOf>,
		change: Record<string, unknown> = {},
	) => {
		const document = structuredClone(
			contractDocument(contract, 'console'),
		) as unknown as {
			paths: Record<string, Record<string, Operation>>
		}

		for (const item of Object.values(document.paths)) {
			Object.assign(item.get as Operation, change)
		}

		return {
			console: document,
		} as never
	}

	it('publishes the sign-in as optional and keeps the 401 and the 403', () => {
		const { codes, document, operation } = published(optional())

		expect(operation['x-access']).toBe('optional')
		expect(operation.security).toEqual([
			{},
			{
				bearer: [],
			},
		])
		expect(codes(401)).toEqual([
			'access.unauthorized',
		])
		expect(codes(403)).toEqual([
			'access.forbidden',
		])
		expect(document.components.securitySchemes).toBeDefined()
	})

	it('drifts when only one side opens to the visitor', () => {
		const closed = contractOf(route())

		expect(diffContract(optional(), realOf(optional()))).toEqual([])

		for (const [contract, real] of [
			[
				optional(),
				realOf(closed),
			],
			[
				closed,
				realOf(optional()),
			],
		] as const) {
			expect(diffContract(contract, real)).toEqual([
				expect.objectContaining({
					problem: 'access',
				}),
			])
		}
	})

	it('drifts when the real route holds no permission', () => {
		expect(
			diffContract(
				optional(),
				realOf(
					contractOf(
						route({
							access: 'session',
							optionalAuth: true,
						}),
					),
				),
			),
		).toEqual([
			expect.objectContaining({
				problem: 'access',
			}),
		])
	})

	it('is refused on a public route, which has no sign-in to make optional', () => {
		expect(() =>
			contractOf(
				route({
					audience: 'auth',
					optionalAuth: true,
				}),
			),
		).toThrow('`optionalAuth` on a public route')
	})
})

describe('the extension of the document', () => {
	it('has the last word on each audience', () => {
		const contract = contractOf(route(), {
			document: (document, audience) =>
				audience === 'console'
					? {
							...document,
							'x-topics': [
								'order.created',
							],
						}
					: document,
		})

		expect(contractDocument(contract, 'console')).toMatchObject({
			paths: contractDocument(contractOf(route()), 'console').paths,
			'x-topics': [
				'order.created',
			],
		})
		expect(contractDocument(contract, 'auth')).not.toHaveProperty('x-topics')
	})
})
