import { request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import {
	PaginatedResponseSchema,
	PaginationSchema,
	QuerySchema,
} from '@turystack/query-dsl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
	type ContractDesign,
	contractDocument,
	defineContract,
	defineRoute,
	diffContract,
	failure,
	serveContract,
	verifyContract,
} from '@/contract/index.js'

const invitation = z.object({
	email: z.string(),
	invitation_id: z.string(),
})

const list = defineRoute({
	audience: 'console',
	method: 'GET',
	mocks: {
		default: {
			data: [
				{
					email: 'ana@acme.test',
					invitation_id: 'inv_1',
				},
			],
		},
		denied: failure(403, 'access.forbidden', 'Not allowed'),
		empty: {
			data: [],
		},
	},
	operationId: 'listInvitations',
	path: 'invitations',
	response: z.object({
		data: z.array(invitation),
	}),
	summary: 'List invitations',
	tag: 'Invitation',
})

const create = defineRoute({
	audience: 'console',
	body: z.object({
		email: z.string().email(),
	}),
	method: 'POST',
	mocks: {
		default: ({ body }) => ({
			email: body.email,
			invitation_id: 'inv_new',
		}),
	},
	operationId: 'createInvitation',
	path: 'invitations',
	response: invitation,
	status: 201,
	summary: 'Invite',
	tag: 'Invitation',
})

const revoke = defineRoute({
	audience: 'console',
	can: 'none',
	impact: 'none',
	method: 'POST',
	mocks: {},
	operationId: 'revokeInvitation',
	path: 'invitations/{invitation_id}:revoke',
	pathParameters: z.object({
		invitation_id: z.string(),
	}),
	removes: true,
	summary: 'Revoke',
	tag: 'Invitation',
})

const contract = defineContract({
	routes: [
		list,
		create,
		revoke,
	],
	title: 'Acme',
})

// biome-ignore lint/suspicious/noExplicitAny: a document edited by hand to drift.
type Loose = any

let server: Server | undefined

async function boot() {
	server = await serveContract(contract, {
		port: 0,
		session: {
			client_id: 'console',
			redirect_uri: 'http://console.acme.localhost:1355/auth/callback',
		},
	})

	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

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

describe('defineRoute', () => {
	it('refuses a path that starts with a slash and a 204 with a body', () => {
		expect(() =>
			defineRoute({
				audience: 'console',
				method: 'GET',
				mocks: {},
				operationId: 'getX',
				path: '/x',
				summary: 'x',
				tag: 'X',
			}),
		).toThrow(/after the audience/u)
		expect(() =>
			defineRoute({
				audience: 'console',
				method: 'GET',
				mocks: {
					default: {},
				},
				operationId: 'getX',
				path: 'x',
				response: z.object({}),
				status: 204,
				summary: 'x',
				tag: 'X',
			}),
		).toThrow(/204/u)
	})

	it('takes a 202 that answers the operation it accepted, publishes it, and refuses one without', () => {
		const operation = z.object({
			operation_id: z.string(),
			poll: z.string(),
			status: z.enum([
				'queued',
				'running',
				'succeeded',
				'failed',
			]),
		})
		const generate = defineRoute({
			audience: 'console',
			impact: 'none',
			method: 'POST',
			mocks: {
				default: {
					operation_id: 'op_1',
					poll: '/api/v1/console/operations/op_1',
					status: 'queued',
				},
			},
			operationId: 'generateReports',
			path: 'reports:generate',
			response: operation,
			status: 202,
			summary: 'Generate reports',
			tag: 'Report',
		})

		expect(generate.status).toBe(202)
		expect(
			contractDocument(
				defineContract({
					routes: [
						generate,
					],
					title: 'x',
				}),
				'console',
			).paths['/api/v1/console/reports:generate']?.post?.responses,
		).toHaveProperty('202')
		expect(() =>
			defineRoute({
				audience: 'console',
				impact: 'none',
				method: 'POST',
				mocks: {},
				operationId: 'generateReports',
				path: 'reports:generate',
				status: 202,
				summary: 'Generate reports',
				tag: 'Report',
			}),
		).toThrow(/202 answers the operation/u)
	})

	it('refuses one operation declared twice', () => {
		expect(() =>
			defineContract({
				routes: [
					list,
					list,
				],
				title: 'x',
			}),
		).toThrow(/declared twice/u)
	})

	const roleOf = (
		audience: string,
		shape: z.ZodRawShape,
		path = 'roles/{role_id}',
	) =>
		defineRoute({
			audience,
			method: 'GET',
			mocks: {},
			operationId: path === 'roles/{role_id}' ? 'getRole' : 'getOwnRole',
			path,
			response: z.object(shape).meta({
				id: 'Role',
			}),
			summary: 'Get a role',
			tag: 'Role',
		})

	it('accepts one component id with a shape of its own in each audience', () => {
		const contract = defineContract({
			routes: [
				roleOf('console', {
					role_id: z.string(),
				}),
				roleOf('backoffice', {
					organization_id: z.string(),
					role_id: z.string(),
				}),
			],
			title: 'x',
		})
		const roleIn = (audience: string) =>
			contractDocument(contract, audience).components.schemas.Role as {
				properties: Record<string, unknown>
			}

		expect(Object.keys(roleIn('console').properties)).toEqual([
			'role_id',
		])
		expect(Object.keys(roleIn('backoffice').properties)).toEqual([
			'organization_id',
			'role_id',
		])
	})

	it('refuses one component id with two shapes in one audience, naming the route', () => {
		expect(() =>
			defineContract({
				routes: [
					roleOf('console', {
						role_id: z.string(),
					}),
					roleOf(
						'console',
						{
							organization_id: z.string(),
							role_id: z.string(),
						},
						'me/role',
					),
				],
				title: 'x',
			}),
		).toThrow(
			/two different schemas publish the component 'Role'.*in the audience 'console', at GET \/v1\/console\/me\/role/u,
		)
	})

	it('accepts one component id repeated with one shape across audiences', () => {
		expect(() =>
			defineContract({
				routes: [
					roleOf('console', {
						role_id: z.string(),
					}),
					roleOf('backoffice', {
						role_id: z.string(),
					}),
				],
				title: 'x',
			}),
		).not.toThrow()
	})

	it('accepts one component id repeated with one shape in one audience', () => {
		expect(() =>
			defineContract({
				routes: [
					roleOf('console', {
						role_id: z.string(),
					}),
					roleOf(
						'console',
						{
							role_id: z.string(),
						},
						'me/role',
					),
				],
				title: 'x',
			}),
		).not.toThrow()
	})
})

describe('verifyContract', () => {
	it('passes a contract whose mocks fit its schemas', () => {
		expect(verifyContract(contract)).toEqual([])
	})

	it('names the route and the scenario whose mock does not fit', () => {
		const broken = defineContract({
			routes: [
				defineRoute({
					audience: 'console',
					method: 'GET',
					mocks: {
						default: {
							email: 1,
						} as never,
					},
					operationId: 'getBroken',
					path: 'broken',
					response: invitation,
					summary: 'x',
					tag: 'X',
				}),
			],
			title: 'x',
		})

		expect(verifyContract(broken)[0]).toMatch(
			/GET \/console\/broken › default: email/u,
		)
	})
})

describe('serveContract', () => {
	it('binds to loopback only', async () => {
		await boot()

		expect((server as Server).address()).toMatchObject({
			address: '127.0.0.1',
		})
	})

	it('listens on the PORT portless hands it when no port is given', async () => {
		vi.stubEnv('PORT', '0')
		server = await serveContract(contract, {})
		vi.unstubAllEnvs()

		expect((server.address() as AddressInfo).port).toBeGreaterThan(0)
	})

	it('serves each audience its own OpenAPI document', async () => {
		const base = await boot()
		const document = (await (
			await fetch(`${base}/api/v1/console/openapi`)
		).json()) as {
			paths: Record<string, unknown>
		}

		expect(Object.keys(document.paths)).toContain('/api/v1/console/invitations')
	})

	it('keeps state: a created row is listed until the reset', async () => {
		const base = await boot()
		const created = await fetch(`${base}/api/v1/console/invitations`, {
			body: JSON.stringify({
				email: 'bia@acme.test',
			}),
			headers: {
				'content-type': 'application/json',
			},
			method: 'POST',
		})

		expect(created.status).toBe(201)

		const read = async () =>
			(
				(await (await fetch(`${base}/api/v1/console/invitations`)).json()) as {
					data: unknown[]
				}
			).data

		expect(await read()).toHaveLength(2)

		await fetch(`${base}/__design/reset`, {
			method: 'POST',
		})

		expect(await read()).toHaveLength(1)
	})

	it('keeps state: a created row comes first, a removed row leaves, a scenario change forgets both', async () => {
		const base = await boot()
		const post = (path: string, body?: unknown) =>
			fetch(`${base}/api/v1/console/${path}`, {
				...(body
					? {
							body: JSON.stringify(body),
						}
					: {}),
				headers: {
					'content-type': 'application/json',
				},
				method: 'POST',
			})
		const read = async () =>
			(
				(await (await fetch(`${base}/api/v1/console/invitations`)).json()) as {
					data: {
						email: string
						invitation_id: string
					}[]
				}
			).data

		const created = (await (
			await post('invitations', {
				email: 'bia@acme.test',
			})
		).json()) as {
			invitation_id: string
		}

		expect(created.invitation_id).not.toBe('inv_new')
		expect((await read()).map((row) => row.email)).toEqual([
			'bia@acme.test',
			'ana@acme.test',
		])

		expect((await post('invitations/inv_1:revoke')).status).toBe(204)
		expect(await read()).toEqual([
			{
				email: 'bia@acme.test',
				invitation_id: created.invitation_id,
			},
		])

		await fetch(`${base}/__design/scenario`, {
			body: JSON.stringify({
				operationId: 'console.listInvitations',
				scenario: 'default',
			}),
			headers: {
				'content-type': 'application/json',
			},
			method: 'POST',
		})

		expect((await read()).map((row) => row.email)).toEqual([
			'ana@acme.test',
		])
	})

	const chooseScenario = (base: string, body: unknown) =>
		fetch(`${base}/__design/scenario`, {
			body: JSON.stringify(body),
			headers: {
				'content-type': 'application/json',
			},
			method: 'POST',
		})

	const readDesign = async (base: string) =>
		(await (await fetch(`${base}/__design`)).json()) as ContractDesign

	it('sets a scenario on one operation: every other one keeps its default', async () => {
		const base = await boot()

		expect(
			(
				await chooseScenario(base, {
					operationId: 'console.listInvitations',
					scenario: 'denied',
				})
			).status,
		).toBe(204)

		const denied = await fetch(`${base}/api/v1/console/invitations`)

		expect(denied.status).toBe(403)
		expect(await denied.json()).toEqual({
			code: 'access.forbidden',
			message: 'Not allowed',
			status_code: 403,
		})
		expect(
			(
				await fetch(`${base}/api/v1/console/invitations`, {
					body: JSON.stringify({
						email: 'bia@acme.test',
					}),
					method: 'POST',
				})
			).status,
		).toBe(201)
		expect(
			(
				await fetch(`${base}/api/v1/console/invitations/inv_1:revoke`, {
					method: 'POST',
				})
			).status,
		).toBe(204)
		expect((await readDesign(base)).active).toEqual({
			'console.listInvitations': 'denied',
		})
	})

	it('hands a function mock the scenario of its own operation', async () => {
		const seen: string[] = []
		const echo = defineContract({
			routes: [
				defineRoute({
					audience: 'console',
					method: 'GET',
					mocks: {
						default: ({ scenario }) => {
							seen.push(scenario)

							return {
								data: [],
							}
						},
						empty: ({ scenario }) => {
							seen.push(scenario)

							return {
								data: [],
							}
						},
					},
					operationId: 'listInvitations',
					path: 'invitations',
					response: z.object({
						data: z.array(invitation),
					}),
					summary: 'List invitations',
					tag: 'Invitation',
				}),
			],
			title: 'Acme',
		})

		server = await serveContract(echo, {
			port: 0,
		})

		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

		await fetch(`${base}/api/v1/console/invitations`)
		await chooseScenario(base, {
			operationId: 'console.listInvitations',
			scenario: 'empty',
		})
		await fetch(`${base}/api/v1/console/invitations`)

		expect(seen).toEqual([
			'default',
			'empty',
		])
	})

	it('hands a function mock the locale the real API would read in, and refuses one it does not serve', async () => {
		const seen: (string | undefined)[] = []
		const named = defineContract({
			locales: [
				'pt-br',
				'en',
			],
			routes: [
				defineRoute({
					audience: 'console',
					method: 'GET',
					mocks: {
						default: ({ locale }) => {
							seen.push(locale)

							return {
								data: [],
							}
						},
					},
					operationId: 'listInvitations',
					path: 'invitations',
					response: z.object({
						data: z.array(invitation),
					}),
					summary: 'List invitations',
					tag: 'Invitation',
				}),
			],
			title: 'Acme',
		})

		server = await serveContract(named, {
			port: 0,
		})

		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/console/invitations`

		await fetch(url, {
			headers: {
				'accept-language': 'en-GB,pt;q=0.5',
				'x-locale': 'pt-BR',
			},
		})
		await fetch(url, {
			headers: {
				'accept-language': 'fr;q=0.9,en-US;q=0.8',
			},
		})
		await fetch(url, {
			headers: {
				'accept-language': 'ja',
			},
		})
		await fetch(url)

		const refused = await fetch(url, {
			headers: {
				'x-locale': 'ja',
			},
		})

		expect(seen).toEqual([
			'pt-br',
			'en',
			undefined,
			undefined,
		])
		expect(refused.status).toBe(400)
		expect(await refused.json()).toMatchObject({
			code: 'request.locale_unsupported',
			locales: [
				'pt-br',
				'en',
			],
		})
	})

	it('hands a function mock no locale when the contract declares none', async () => {
		const seen: (string | undefined)[] = []
		const plain = defineContract({
			routes: [
				defineRoute({
					audience: 'console',
					method: 'GET',
					mocks: {
						default: ({ locale }) => {
							seen.push(locale)

							return {
								data: [],
							}
						},
					},
					operationId: 'listInvitations',
					path: 'invitations',
					response: z.object({
						data: z.array(invitation),
					}),
					summary: 'List invitations',
					tag: 'Invitation',
				}),
			],
			title: 'Acme',
		})

		server = await serveContract(plain, {
			port: 0,
		})

		const answer = await fetch(
			`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/console/invitations`,
			{
				headers: {
					'x-locale': 'ja',
				},
			},
		)

		expect(answer.status).toBe(200)
		expect(seen).toEqual([
			undefined,
		])
	})

	it('puts an operation back on default when it is asked for default', async () => {
		const base = await boot()

		await chooseScenario(base, {
			operationId: 'console.listInvitations',
			scenario: 'empty',
		})
		await chooseScenario(base, {
			operationId: 'console.listInvitations',
			scenario: 'default',
		})

		expect((await readDesign(base)).active).toEqual({})
		expect(
			(
				(await (await fetch(`${base}/api/v1/console/invitations`)).json()) as {
					data: unknown[]
				}
			).data,
		).toHaveLength(1)
	})

	it('refuses an unknown operation, and a scenario that operation does not have', async () => {
		const base = await boot()
		const unknownOperation = await chooseScenario(base, {
			operationId: 'console.nope',
			scenario: 'empty',
		})

		expect(unknownOperation.status).toBe(400)
		expect(
			(
				(await unknownOperation.json()) as {
					code: string
				}
			).code,
		).toBe('contract.unknown_operation')

		// `empty` exists in the contract, but only on the list.
		const elsewhere = await chooseScenario(base, {
			operationId: 'console.createInvitation',
			scenario: 'empty',
		})

		expect(elsewhere.status).toBe(400)
		expect(await elsewhere.json()).toEqual({
			code: 'contract.unknown_scenario',
			message: 'Scenarios of console.createInvitation: default',
			status_code: 400,
		})

		for (const body of [
			{
				scenario: 'empty',
			},
			{
				operationId: 'console.listInvitations',
			},
			{
				operationId: 'console.listInvitations',
				scenario: 1,
			},
			'not an object',
		]) {
			expect(
				(await chooseScenario(base, body)).status,
				JSON.stringify(body),
			).toBe(400)
		}

		expect((await readDesign(base)).active).toEqual({})
	})

	it('resets every operation to default, and the rows to the seed', async () => {
		const base = await boot()

		await chooseScenario(base, {
			operationId: 'console.listInvitations',
			scenario: 'empty',
		})
		await fetch(`${base}/__design/reset`, {
			method: 'POST',
		})

		expect((await readDesign(base)).active).toEqual({})
		expect(
			(
				(await (await fetch(`${base}/api/v1/console/invitations`)).json()) as {
					data: unknown[]
				}
			).data,
		).toHaveLength(1)
	})

	describe('the page each app is on', () => {
		const call = (
			base: string,
			path: string,
			referer?: string,
			method = 'GET',
		) =>
			fetch(`${base}${path}`, {
				headers: referer
					? {
							referer,
						}
					: {},
				method,
			})

		it('records, by origin, the page of the Referer and the operations it called', async () => {
			const base = await boot()
			const members = 'http://console.acme.localhost:1355/settings/members'

			await call(base, '/api/v1/console/invitations', `${members}?q=ana`)
			await call(
				base,
				'/api/v1/console/invitations/inv_1:revoke',
				members,
				'POST',
			)
			// The same operation twice is listed once.
			await call(base, '/api/v1/console/invitations', members)
			await call(
				base,
				'/api/v1/console/invitations',
				'http://backoffice.acme.localhost:1355/',
			)
			await chooseScenario(base, {
				operationId: 'console.listInvitations',
				scenario: 'empty',
			})

			const { apps } = await readDesign(base)

			expect(apps).toEqual([
				{
					origin: 'http://console.acme.localhost:1355',
					page: '/settings/members',
					pages: [
						{
							operations: [
								{
									method: 'GET',
									operationId: 'console.listInvitations',
									path: '/api/v1/console/invitations',
									scenario: 'empty',
									scenarios: [
										'default',
										'denied',
										'empty',
									],
									summary: 'List invitations',
								},
								{
									method: 'POST',
									operationId: 'console.revokeInvitation',
									path: '/api/v1/console/invitations/{invitation_id}:revoke',
									scenario: 'default',
									scenarios: [
										'default',
									],
									summary: 'Revoke',
								},
							],
							path: '/settings/members',
							url: members,
						},
					],
				},
				{
					origin: 'http://backoffice.acme.localhost:1355',
					page: '/',
					pages: [
						expect.objectContaining({
							path: '/',
							url: 'http://backoffice.acme.localhost:1355/',
						}),
					],
				},
			])
		})

		it('keeps every page an app visited, so a revisit served from cache still lists its operations', async () => {
			const base = await boot()
			const origin = 'http://console.acme.localhost:1355'

			await call(
				base,
				'/api/v1/console/invitations',
				`${origin}/settings/members`,
			)
			await call(base, '/api/v1/console/invitations', `${origin}/profile`)

			const [app] = (await readDesign(base)).apps

			expect(app?.page).toBe('/profile')
			expect(app?.pages.map(({ path }) => path)).toEqual([
				'/settings/members',
				'/profile',
			])
		})

		it('records nothing without a Referer, from another origin, or for a route the contract lacks', async () => {
			const base = await boot()

			await call(base, '/api/v1/console/invitations')
			await call(
				base,
				'/api/v1/console/invitations',
				'https://evil.example/settings',
			)
			await call(base, '/api/v1/console/invitations', 'not a url')
			await call(
				base,
				'/api/v1/console/nope',
				'http://console.acme.localhost:1355/',
			)

			expect((await readDesign(base)).apps).toEqual([])
		})

		it('keeps the pages through a reset: they are what the browser did, not data', async () => {
			const base = await boot()

			await call(
				base,
				'/api/v1/console/invitations',
				'http://console.acme.localhost:1355/settings/members',
			)
			await fetch(`${base}/__design/reset`, {
				method: 'POST',
			})

			expect((await readDesign(base)).apps).toHaveLength(1)
		})
	})

	it('validates the body as the real route does', async () => {
		const base = await boot()
		const response = await fetch(`${base}/api/v1/console/invitations`, {
			body: JSON.stringify({
				email: 'nope',
			}),
			method: 'POST',
		})

		expect(response.status).toBe(400)
		expect(
			(
				(await response.json()) as {
					code: string
				}
			).code,
		).toBe('validation.invalid_payload')
	})

	it('says so when a function mock answers what its schema refuses', async () => {
		const broken = defineContract({
			routes: [
				defineRoute({
					audience: 'console',
					method: 'GET',
					mocks: {
						default: () =>
							({
								email: 1,
							}) as never,
					},
					operationId: 'getBroken',
					path: 'broken',
					response: invitation,
					summary: 'x',
					tag: 'X',
				}),
			],
			title: 'x',
		})

		server = await serveContract(broken, {
			port: 0,
		})

		const response = await fetch(
			`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/console/broken`,
		)

		expect(response.status).toBe(500)
		expect(
			(
				(await response.json()) as {
					code: string
				}
			).code,
		).toBe('contract.invalid_mock')
	})

	it('answers an unknown route with 404 and allows the calling origin', async () => {
		const base = await boot()
		const response = await fetch(`${base}/api/v1/console/nope`, {
			headers: {
				origin: 'http://console.acme.localhost:1355',
			},
		})

		expect(response.status).toBe(404)
		expect(response.headers.get('access-control-allow-origin')).toBe(
			'http://console.acme.localhost:1355',
		)
		expect(response.headers.get('access-control-allow-credentials')).toBe(
			'true',
		)
	})

	it('fakes the whole sign-in without a token', async () => {
		const base = await boot()
		const authorize = await fetch(
			`${base}/api/v1/auth/authorize?redirect_uri=${encodeURIComponent('http://console.acme.localhost:1355/auth/callback')}`,
			{
				redirect: 'manual',
			},
		)

		expect(authorize.status).toBe(302)
		expect(authorize.headers.get('location')).toBe(
			'http://console.acme.localhost:1355/auth/callback?code=design',
		)

		for (const path of [
			'token',
			'refresh',
		]) {
			const session = (await (
				await fetch(`${base}/api/v1/auth/${path}`, {
					method: 'POST',
				})
			).json()) as {
				expires_at: number
			}

			expect(session.expires_at).toBeGreaterThan(Date.now())
		}
	})
})

describe('diffContract', () => {
	const console = () =>
		JSON.parse(JSON.stringify(contractDocument(contract, 'console'))) as {
			paths: Record<string, Record<string, Record<string, unknown>>>
		}

	it('is empty for a document that matches', () => {
		expect(
			diffContract(contract, {
				console: console(),
			}),
		).toEqual([])
	})

	it('reads $ref in the real document and ignores required order', () => {
		const real = console() as unknown as {
			components: {
				requestBodies?: unknown
			}
			paths: Record<string, Record<string, Record<string, unknown>>>
		}
		const post = real.paths['/api/v1/console/invitations']?.post

		real.components.requestBodies = {
			Invite: post?.requestBody,
		}

		if (post) {
			post.requestBody = {
				$ref: '#/components/requestBodies/Invite',
			}
		}

		expect(
			diffContract(contract, {
				console: real,
			}),
		).toEqual([])
	})

	it('reports an operation missing on either side', () => {
		const real = console()

		delete real.paths['/api/v1/console/invitations']?.post
		real.paths['/api/v1/console/extra'] = {
			get: {
				responses: {},
				tags: [
					'Extra',
				],
			},
		}

		expect(
			diffContract(contract, {
				console: real,
			}),
		).toEqual(
			expect.arrayContaining([
				{
					audience: 'console',
					operation: 'POST /invitations',
					problem: 'missing-in-api',
				},
				{
					audience: 'console',
					operation: 'GET /extra',
					problem: 'missing-in-contract',
				},
			]),
		)
	})

	it('leaves alone only what the OAuth lib publishes, on auth', () => {
		const auth = defineContract({
			routes: [
				defineRoute({
					audience: 'auth',
					method: 'POST',
					mocks: {
						default: {
							next_action: {
								type: 'redirect',
								url: '/x',
							},
						},
					},
					operationId: 'postSignIn',
					path: 'sign-in',
					response: z.object({
						next_action: z.object({
							type: z.literal('redirect'),
							url: z.string(),
						}),
					}),
					summary: 'Sign in',
					tag: 'Session',
				}),
			],
			title: 'Auth',
		})
		const library = (path: string, tag: string) => ({
			...contractDocument(auth, 'auth'),
			paths: {
				...contractDocument(auth, 'auth').paths,
				[`/api/v1/auth/${path}`]: {
					get: {
						responses: {},
						tags: [
							tag,
						],
					},
				},
			},
		})

		for (const path of [
			'authorize',
			'transaction',
			'token',
			'refresh',
		]) {
			expect(
				diffContract(auth, {
					auth: library(path, 'OAuth'),
				}),
			).toEqual([])
		}

		// A tag is a string: a domain route cannot opt out by naming it.
		expect(
			diffContract(auth, {
				auth: library('secret', 'OAuth'),
			}),
		).toEqual([
			expect.objectContaining({
				operation: 'GET /secret',
				problem: 'missing-in-contract',
			}),
		])

		const real = console()

		real.paths['/api/v1/console/authorize'] = {
			get: {
				responses: {},
				tags: [
					'OAuth',
				],
			},
		}

		expect(
			diffContract(contract, {
				console: real,
			}),
		).toEqual([
			expect.objectContaining({
				operation: 'GET /authorize',
				problem: 'missing-in-contract',
			}),
		])
	})

	it('reports a changed response, status and body', () => {
		const real = console() as unknown as {
			paths: Record<string, Record<string, Loose>>
		}
		const path = real.paths['/api/v1/console/invitations'] as Record<
			string,
			Loose
		>

		path.get.responses['200'].content[
			'application/json'
		].schema.properties.data = {
			type: 'string',
		}
		path.post.requestBody.content['application/json'].schema.properties.email =
			{
				type: 'number',
			}
		path.post.responses = {
			'200': path.post.responses['201'],
		}

		expect(
			diffContract(contract, {
				console: real,
			}).map((item) => `${item.operation} ${item.problem}`),
		).toEqual([
			'GET /invitations response',
			'POST /invitations body',
			'POST /invitations status',
		])
	})

	it('reports a whole audience the API does not publish', () => {
		expect(diffContract(contract, {})[0]?.problem).toBe('missing-in-api')
	})
})

describe('diffContract compares what it says it compares', () => {
	const document = (route: Partial<Parameters<typeof defineRoute>[0]>) =>
		defineContract({
			routes: [
				defineRoute({
					audience: 'console',
					method: 'GET',
					mocks: {
						default: {},
					},
					operationId: 'getX',
					path: 'x',
					response: z.object({
						a: z.string(),
					}),
					summary: 's',
					tag: 'T',
					...route,
				}),
			],
			title: 't',
		})
	const problems = (
		wanted: Parameters<typeof document>[0],
		found: Parameters<typeof document>[0],
	) =>
		diffContract(document(wanted), {
			console: contractDocument(document(found), 'console'),
		}).map((drift) => drift.problem)

	// H1: `title`, `description` and `example` are field names here.
	it('reads a field called title, description or example', () => {
		expect(
			problems(
				{
					response: z.object({
						title: z.string(),
					}),
				},
				{
					response: z.object({
						title: z.number(),
					}),
				},
			),
		).toEqual([
			'response',
		])
		expect(
			problems(
				{
					response: z.object({
						a: z.string(),
					}),
				},
				{
					response: z.object({
						a: z.string(),
						description: z.string().optional(),
					}),
				},
			),
		).toEqual([
			'response',
		])
		expect(
			problems(
				{
					body: z.object({
						example: z.string(),
					}),
					method: 'POST',
				},
				{
					body: z.object({
						example: z.boolean(),
					}),
					method: 'POST',
				},
			),
		).toEqual([
			'body',
		])
	})

	it('still ignores prose, and the order of an enum', () => {
		expect(
			problems(
				{
					response: z.object({
						a: z
							.enum([
								'x',
								'y',
							])
							.meta({
								description: 'One',
								example: 'x',
								title: 'A',
							}),
					}),
				},
				{
					response: z.object({
						a: z
							.enum([
								'y',
								'x',
							])
							.meta({
								description: 'Two',
							}),
					}),
				},
			),
		).toEqual([])
	})

	// H4
	it('compares the schema of a query and of a path parameter', () => {
		expect(
			problems(
				{
					query: z.object({
						status: z
							.enum([
								'a',
								'b',
							])
							.optional(),
					}),
				},
				{
					query: z.object({
						status: z.boolean().optional(),
					}),
				},
			),
		).toEqual([
			'query',
		])
		expect(
			problems(
				{
					path: 'x/{id}',
					pathParameters: z.object({
						id: z.uuid(),
					}),
				},
				{
					path: 'x/{id}',
					pathParameters: z.object({
						id: z.number(),
					}),
				},
			),
		).toEqual([
			'path-parameters',
		])
	})

	// M2
	it('keeps another version apart from v1', () => {
		const contract = document({})
		const v1 = contractDocument(contract, 'console')
		const operation = v1.paths['/api/v1/console/x']

		expect(
			diffContract(contract, {
				console: {
					...v1,
					paths: {
						'/api/v2/console/x': operation,
					},
				},
			}).map((drift) => `${drift.operation} ${drift.problem}`),
		).toEqual([
			'GET /x missing-in-api',
			'GET /api/v2/console/x missing-in-contract',
		])
		expect(
			diffContract(contract, {
				console: {
					...v1,
					paths: {
						'/api/v1/console/x': operation,
						'/api/v2/console/x': operation,
					},
				},
			}).map((drift) => drift.problem),
		).toEqual([
			'missing-in-contract',
		])
	})

	// M4
	it('lists a query that is an intersection, as @Route does', () => {
		const query = z.intersection(
			z.object({
				a: z.string(),
			}),
			z.object({
				b: z.string().optional(),
			}),
		)
		const parameters = contractDocument(
			document({
				query,
			}),
			'console',
		).paths['/api/v1/console/x']?.get?.parameters

		expect(parameters).toEqual([
			expect.objectContaining({
				name: 'a',
				required: true,
			}),
			expect.objectContaining({
				name: 'b',
				required: false,
			}),
		])
	})

	// M5
	it('reports a required header and a media type the contract does not have', () => {
		const contract = document({
			method: 'POST',
		})
		const real = () =>
			JSON.parse(JSON.stringify(contractDocument(contract, 'console'))) as {
				paths: Record<string, Record<string, Record<string, unknown>>>
			}
		const withHeader = real()
		const operation = (doc: ReturnType<typeof real>) =>
			doc.paths['/api/v1/console/x']?.post as Record<string, unknown>

		operation(withHeader).parameters = [
			{
				in: 'header',
				name: 'Idempotency-Key',
				required: true,
				schema: {
					type: 'string',
				},
			},
		]

		const withUpload = real()

		operation(withUpload).requestBody = {
			content: {
				'multipart/form-data': {
					schema: {
						type: 'object',
					},
				},
			},
			required: true,
		}

		expect(
			diffContract(contract, {
				console: withHeader,
			}).map((drift) => drift.problem),
		).toEqual([
			'headers',
		])
		expect(
			diffContract(contract, {
				console: withUpload,
			}).map((drift) => drift.problem),
		).toEqual([
			'media-type',
		])
		// Declared in the contract, it is the same document again.
		const declared = document({
			headers: z.object({
				'idempotency-key': z.string(),
			}),
			method: 'POST',
		})

		expect(
			diffContract(declared, {
				console: withHeader,
			}).map((drift) => drift.problem),
		).toEqual([])
	})

	// H5
	it('refuses to compare a contract with no routes', () => {
		expect(() =>
			diffContract(
				defineContract({
					routes: [],
					title: 'Empty',
				}),
				{},
			),
		).toThrow(/no routes/)
	})
})

describe('serveContract pages a list the way the real API does', () => {
	const people = Array.from(
		{
			length: 25,
		},
		(_, index) => ({
			email: `person-${index + 1}@acme.test`,
			invitation_id: `inv_${index + 1}`,
		}),
	)
	const paged = defineContract({
		routes: [
			defineRoute({
				audience: 'console',
				kind: 'list',
				method: 'GET',
				mocks: {
					default: {
						data: people,
						meta: {
							limit: 20,
							mode: 'page' as const,
							page: 1,
							total_items: people.length,
							total_pages: 2,
						},
					},
				},
				operationId: 'listInvitations',
				path: 'invitations',
				query: QuerySchema({
					pagination: PaginationSchema({
						defaultLimit: 20,
						maxLimit: 50,
					}),
				}),
				response: PaginatedResponseSchema(invitation),
				summary: 'List invitations',
				tag: 'Invitation',
			}),
		],
		title: 'Acme',
	})

	async function read(search: string) {
		server = await serveContract(paged, {
			port: 0,
		})

		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

		return (await (
			await fetch(`${base}/api/v1/console/invitations${search}`)
		).json()) as {
			data: {
				email: string
			}[]
			meta: Record<string, unknown>
		}
	}

	it('answers the page size the request asks for, over every row', async () => {
		const answer = await read('?limit=10')

		expect(answer.data).toHaveLength(10)
		expect(answer.meta).toMatchObject({
			limit: 10,
			page: 1,
			total_items: 25,
			total_pages: 3,
		})
	})

	it('answers the page asked for, the last one short', async () => {
		const answer = await read('?limit=10&page=3')

		expect(answer.data.map((row) => row.email)).toEqual([
			'person-21@acme.test',
			'person-22@acme.test',
			'person-23@acme.test',
			'person-24@acme.test',
			'person-25@acme.test',
		])
		expect(answer.meta).toMatchObject({
			page: 3,
			total_items: 25,
		})
	})

	it('answers the default size when the request asks none', async () => {
		const answer = await read('')

		expect(answer.data).toHaveLength(20)
		expect(answer.meta).toMatchObject({
			limit: 20,
			total_pages: 2,
		})
	})
})

describe('serveContract survives a bad request', () => {
	const boot = async (route: Partial<Parameters<typeof defineRoute>[0]>) => {
		server = await serveContract(
			defineContract({
				routes: [
					defineRoute({
						audience: 'console',
						method: 'GET',
						mocks: {
							default: {
								a: 'x',
							},
						},
						operationId: 'getX',
						path: 'x',
						response: z.object({
							a: z.string(),
						}),
						summary: 's',
						tag: 'T',
						...route,
					}),
				],
				title: 't',
			}),
			{
				port: 0,
			},
		)

		const { port } = server.address() as AddressInfo

		return `http://127.0.0.1:${port}`
	}
	const raw = (base: string, target: string) =>
		new Promise<number>((resolve, reject) => {
			const { hostname, port } = new URL(base)

			request(
				{
					hostname,
					path: target,
					port,
				},
				(response) => {
					response.resume()
					resolve(response.statusCode ?? 0)
				},
			)
				.on('error', reject)
				.end()
		})

	// M6
	it('answers a target that is no URL, and keeps answering', async () => {
		const base = await boot({})

		expect(await raw(base, '//')).toBe(500)
		expect((await fetch(`${base}/api/v1/console/x`)).status).toBe(200)
	})

	it('answers a mock that cannot be serialized, and keeps answering', async () => {
		const circular: Record<string, unknown> = {
			a: 'x',
		}

		circular.self = circular

		const base = await boot({
			mocks: {
				default: () => circular,
			},
			response: z.looseObject({
				a: z.string(),
			}),
		})
		const response = await fetch(`${base}/api/v1/console/x`)

		expect(response.status).toBe(500)
		expect(((await response.json()) as Loose).code).toBe('contract.mock_failed')
		expect((await fetch(`${base}/__design`)).status).toBe(200)
	})

	// L5
	it('validates query and path parameters, 400 like the real route', async () => {
		const base = await boot({
			path: 'x/{id}',
			pathParameters: z.object({
				id: z.uuid(),
			}),
			query: z.object({
				page: z.coerce.number(),
			}),
		})
		const id = '018f0e4a-7b1c-7000-8000-000000000000'
		const bad = await fetch(`${base}/api/v1/console/x/nope?page=1`)

		expect(bad.status).toBe(400)
		expect(((await bad.json()) as Loose).code).toBe(
			'validation.invalid_payload',
		)
		expect(
			(await fetch(`${base}/api/v1/console/x/${id}?page=abc`)).status,
		).toBe(400)
		expect(
			(await fetch(`${base}/api/v1/console/x/${id}?page=2&fields=a`)).status,
		).toBe(200)
	})

	// L4
	it('lets only local origins read its answers', async () => {
		const base = await boot({})
		const allowed = async (origin: string) =>
			(
				await fetch(`${base}/api/v1/console/x`, {
					headers: {
						origin,
					},
				})
			).headers.get('access-control-allow-origin')

		for (const origin of [
			'http://localhost:3001',
			'https://console.acme.localhost',
			'http://127.0.0.1:1355',
		]) {
			expect(await allowed(origin)).toBe(origin)
		}

		for (const origin of [
			'https://evil.example',
			'https://localhost.evil.example',
			'null',
		]) {
			expect(await allowed(origin)).toBeNull()
		}
	})
})

describe('what the real API can answer', () => {
	const route = (response: z.ZodType) => () =>
		defineRoute({
			audience: 'console',
			method: 'GET',
			operationId: 'getX',
			path: 'x',
			response,
			summary: 's',
			tag: 'T',
		})

	for (const [name, response] of Object.entries({
		boolean: z.boolean(),
		'nullable object': z
			.object({
				a: z.string(),
			})
			.nullable(),
		number: z.number(),
		string: z.string(),
		'union with a scalar': z.union([
			z.object({
				a: z.string(),
			}),
			z.string(),
		]),
	})) {
		it(`refuses a response that is a ${name}`, () => {
			expect(route(response)).toThrow(/an object or an array/)
		})
	}

	for (const [name, response] of Object.entries({
		array: z.array(z.string()),
		object: z.object({
			a: z.string(),
		}),
		record: z.record(z.string(), z.number()),
		'union of objects': z.union([
			z.object({
				a: z.string(),
			}),
			z.object({
				b: z.string(),
			}),
		]),
	})) {
		it(`accepts a response that is a ${name}`, () => {
			expect(route(response)).not.toThrow()
		})
	}

	it('strips what the real API strips, so the Design shows the same', async () => {
		server = await serveContract(
			defineContract({
				routes: [
					defineRoute({
						audience: 'console',
						method: 'GET',
						mocks: {
							default: {
								id: '1',
								token: 't',
								webhook: {
									secret: 's',
									url: 'u',
								},
							},
						},
						operationId: 'getX',
						path: 'x',
						response: z.object({
							id: z.string(),
							token: z.string(),
							webhook: z.object({
								secret: z.string(),
								url: z.string(),
							}),
						}),
						summary: 's',
						tag: 'T',
					}),
				],
				title: 't',
			}),
			{
				port: 0,
			},
		)

		const { port } = server.address() as AddressInfo

		expect(
			await (await fetch(`http://127.0.0.1:${port}/api/v1/console/x`)).json(),
		).toEqual({
			id: '1',
			webhook: {
				url: 'u',
			},
		})
	})
})

describe('a route with a version (ARC-CTR-6)', () => {
	const versioned = (version: number | undefined, field: string) =>
		defineRoute({
			audience: 'console',
			method: 'GET',
			mocks: {
				default: {
					[field]: 'x',
				},
			},
			operationId: 'getX',
			path: 'x',
			response: z.object({
				[field]: z.string(),
			}),
			summary: 's',
			tag: 'T',
			...(version
				? {
						version,
					}
				: {}),
		})
	const both = defineContract({
		routes: [
			versioned(undefined, 'a'),
			versioned(2, 'b'),
		],
		title: 't',
	})

	it('lets two versions of one operation coexist, and compares each', () => {
		const document = contractDocument(both, 'console')

		expect(Object.keys(document.paths)).toEqual([
			'/api/v1/console/x',
			'/api/v2/console/x',
		])
		expect(
			diffContract(both, {
				console: document,
			}),
		).toEqual([])
		expect(
			diffContract(both, {
				console: contractDocument(
					defineContract({
						routes: [
							versioned(undefined, 'a'),
							versioned(2, 'changed'),
						],
						title: 't',
					}),
					'console',
				),
			}).map((drift) => `${drift.operation} ${drift.problem}`),
		).toEqual([
			'GET /api/v2/console/x response',
		])
	})

	it('still refuses one version declared twice', () => {
		expect(() =>
			defineContract({
				routes: [
					versioned(2, 'a'),
					versioned(2, 'b'),
				],
				title: 't',
			}),
		).toThrow(/declared twice/)
	})

	it('answers each version from the mock', async () => {
		server = await serveContract(both, {
			port: 0,
		})

		const { port } = server.address() as AddressInfo
		const read = async (version: number) =>
			(await fetch(`http://127.0.0.1:${port}/api/v${version}/console/x`)).json()

		expect(await read(1)).toEqual({
			a: 'x',
		})
		expect(await read(2)).toEqual({
			b: 'x',
		})
	})
})

describe('diffContract, bounds and sets', () => {
	const contractOf = (field: z.ZodType) =>
		defineContract({
			routes: [
				defineRoute({
					audience: 'console',
					method: 'GET',
					mocks: {
						default: {
							f: 'x',
						},
					},
					operationId: 'getX',
					path: 'x',
					query: z.object({
						f: field,
					}),
					response: z.object({
						f: field,
					}),
					summary: 's',
					tag: 'T',
				}),
			],
			title: 't',
		})
	const differ = (wanted: z.ZodType, found: z.ZodType) =>
		diffContract(contractOf(wanted), {
			console: contractDocument(contractOf(found), 'console'),
		}).map((drift) => drift.problem)

	it('reads a real bound, on a query and on a response', () => {
		const both = [
			'query',
			'response',
		]

		expect(differ(z.number().int().max(50), z.number().int().max(100))).toEqual(
			both,
		)
		expect(differ(z.number().int().min(1), z.number().int())).toEqual(both)
		expect(differ(z.number().min(1).max(50), z.number().min(1))).toEqual(both)
		expect(differ(z.string().min(1), z.string())).toEqual(both)
	})

	it('reads no noise: .int() bounds, branch order, a tuple item description', () => {
		expect(differ(z.number().int(), z.number().int())).toEqual([])
		expect(
			differ(
				z.union([
					z.string(),
					z.number(),
				]),
				z.union([
					z.number(),
					z.string(),
				]),
			),
		).toEqual([])
		expect(
			differ(
				z.tuple([
					z.string().describe('a'),
				]),
				z.tuple([
					z.string(),
				]),
			),
		).toEqual([])
	})
})
