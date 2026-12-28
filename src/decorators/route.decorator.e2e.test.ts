import 'reflect-metadata'

import { Body, Logger, Res, StreamableFile } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { createExceptions } from '@turystack/exceptions'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { Controller } from '@/decorators/controller.decorator.js'
import { Route } from '@/decorators/route.decorator.js'
import { AppErrorTransform } from '@/transforms/app-error.transform.js'
import { ResponseBlacklistTransform } from '@/transforms/response-blacklist.transform.js'
import { ResponseFieldsTransform } from '@/transforms/response-fields.transform.js'
import { ResponseSchemaError } from '@/transforms/response-schema.transform.js'

describe('Route custom method (e2e)', () => {
	it('matches the colon URL through Nest + Express and rejects the slash form', async () => {
		@Controller({
			path: 'invoices',
			tag: 'Invoices',
		})
		class InvoicesController {
			@Route({
				description: 'Pays an invoice.',
				method: 'POST',
				path: ':invoiceId::pay',
				summary: 'Pay Invoice',
			})
			async pay() {}
		}

		const moduleRef = await Test.createTestingModule({
			controllers: [
				InvoicesController,
			],
		}).compile()

		const app = moduleRef.createNestApplication()
		await app.init()
		await app.listen(0)
		const url = await app.getUrl()

		const matched = await fetch(`${url}/invoices/inv-123:pay`, {
			method: 'POST',
		})
		expect(matched.status).toBe(204)

		const slashForm = await fetch(`${url}/invoices/inv-123/pay`, {
			method: 'POST',
		})
		expect(slashForm.status).toBe(404)

		await app.close()
	})
})

/**
 * `parameters.body` used to reach the OpenAPI document and nothing else.
 *
 * The schema was published, the handler was handed whatever arrived, and a
 * missing required field showed up as `undefined` somewhere deeper — a 401 from
 * an authorization check, in the case that made this obvious, on a request that
 * had already written a row. `ARC-DEL-1` says the boundary validates shape.
 */
describe('Route body validation (e2e)', () => {
	const body = z.object({
		email: z.email(),
		tx: z.string().min(1),
	})

	async function start() {
		const seen: unknown[] = []

		@Controller({
			path: 'sessions',
			tag: 'Sessions',
		})
		class SessionsController {
			@Route({
				description: 'Starts a session.',
				method: 'POST',
				parameters: {
					body,
				},
				path: '',
				responses: {
					200: z.object({
						ok: z.boolean(),
					}),
				},
				summary: 'Start',
			})
			async start(@Body() input: z.infer<typeof body>) {
				seen.push(input)

				return {
					ok: true,
				}
			}
		}

		const moduleRef = await Test.createTestingModule({
			controllers: [
				SessionsController,
			],
		}).compile()

		const app = moduleRef.createNestApplication()
		await app.init()
		await app.listen(0)

		return {
			app,
			seen,
			url: await app.getUrl(),
		}
	}

	it('rejects a body missing a required field, and the handler never runs', async () => {
		const { app, seen, url } = await start()

		const response = await fetch(`${url}/sessions`, {
			body: JSON.stringify({
				email: 'someone@example.com',
			}),
			headers: {
				'Content-Type': 'application/json',
			},
			method: 'POST',
		})

		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({
			code: 'validation.invalid_payload',
			errors: [
				expect.objectContaining({
					path: 'tx',
				}),
			],
			message: 'Invalid payload',
			status_code: 400,
		})
		expect(seen).toEqual([])

		await app.close()
	})

	it('passes a valid body through to the handler', async () => {
		const { app, seen, url } = await start()

		const response = await fetch(`${url}/sessions`, {
			body: JSON.stringify({
				email: 'someone@example.com',
				tx: 'abc',
			}),
			headers: {
				'Content-Type': 'application/json',
			},
			method: 'POST',
		})

		expect(response.status).toBe(200)
		expect(seen).toEqual([
			{
				email: 'someone@example.com',
				tx: 'abc',
			},
		])

		await app.close()
	})
})

/**
 * The error body as a client reads it, through Nest, Express and the global
 * `AppErrorTransform` `Server.create` installs: `code` is the stable contract,
 * `message` is human, and no body leaves without a `code`.
 */
describe('Error body contract (e2e)', () => {
	const iamExceptions = createExceptions((exceptionBuilder) =>
		exceptionBuilder.module('iam', {
			conflict: [
				'already_registered',
			],
		}),
	)

	async function start() {
		@Controller({
			path: 'accounts',
			tag: 'Accounts',
		})
		class AccountsController {
			@Route({
				description: 'Signs up.',
				method: 'POST',
				parameters: {
					body: z.object({
						email: z.email(),
					}),
				},
				path: '',
				responses: {
					exceptions: [
						iamExceptions.alreadyRegistered,
					],
				},
				summary: 'Sign Up',
			})
			async signUp(@Body() input: { email: string }) {
				throw new iamExceptions.alreadyRegistered({
					email: input.email,
				})
			}
		}

		const moduleRef = await Test.createTestingModule({
			controllers: [
				AccountsController,
			],
		}).compile()

		const app = moduleRef.createNestApplication()
		app.useGlobalFilters(new AppErrorTransform())
		await app.init()
		await app.listen(0)

		return {
			app,
			url: await app.getUrl(),
		}
	}

	const post = (url: string, body: unknown) =>
		fetch(`${url}/accounts`, {
			body: JSON.stringify(body),
			headers: {
				'Content-Type': 'application/json',
			},
			method: 'POST',
		})

	it('answers a catalogue exception with its catalogue code and a human message', async () => {
		const { app, url } = await start()

		const response = await post(url, {
			email: 'taken@example.com',
		})

		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({
			code: 'iam.already_registered',
			email: 'taken@example.com',
			message: 'Already registered',
			status_code: 409,
		})

		await app.close()
	})

	it('answers a validation failure with validation.invalid_payload and its errors', async () => {
		const { app, url } = await start()

		const response = await post(url, {
			email: 'not-an-email',
		})

		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({
			code: 'validation.invalid_payload',
			errors: [
				expect.objectContaining({
					path: 'email',
				}),
			],
			message: 'Invalid payload',
			status_code: 400,
		})

		await app.close()
	})

	it('answers an unknown route with a category code', async () => {
		const { app, url } = await start()

		const response = await fetch(`${url}/nowhere`)

		expect(response.status).toBe(404)
		const body = await response.json()

		expect(body).toMatchObject({
			code: 'NOT_FOUND',
			status_code: 404,
		})
		// Nest's own NotFoundException body is camelCase; none of it leaves so.
		expect(body).not.toHaveProperty('statusCode')

		await app.close()
	})
})

/**
 * The 200/201 schema used to be documentation: a handler returning one field
 * more sent it. These go through Nest and Express with the server's own
 * interceptors, because the order against them is part of the law.
 */
describe('Route response enforcement (e2e)', () => {
	class Money {
		constructor(readonly cents: number) {}
		toJSON() {
			return `${this.cents} cents`
		}
	}

	class OrderEntity {
		order_id = 'o-1'
		created_at = new Date('2026-11-04T10:00:00.000Z')
		cost_cents = 999

		get label() {
			return `Order ${this.order_id}`
		}
	}

	const order = z.object({
		created_at: z.date(),
		label: z.string(),
		order_id: z.string(),
	})

	async function start(
		handler: () => unknown,
		schema: z.ZodSchema,
		interceptors = [
			new ResponseBlacklistTransform(),
			new ResponseFieldsTransform(),
		],
	) {
		@Controller({
			path: 'orders',
			tag: 'Order',
		})
		class OrdersController {
			@Route({
				description: 'Get',
				method: 'GET',
				path: 'one',
				responses: {
					200: schema,
				},
				summary: 'Get',
			})
			one() {
				return handler()
			}

			@Route({
				description: 'Create',
				method: 'POST',
				path: 'one',
				responses: {
					201: schema,
				},
				summary: 'Create',
			})
			create() {
				return handler()
			}

			@Route({
				description: 'Raw',
				method: 'GET',
				path: 'raw',
				responses: {
					200: schema,
				},
				summary: 'Raw',
			})
			raw(@Res() response: { json(body: unknown): void }) {
				response.json({
					anything: true,
				})
			}

			@Route({
				description: 'Passthrough',
				method: 'GET',
				path: 'through',
				responses: {
					200: schema,
				},
				summary: 'Passthrough',
			})
			through(
				@Res({
					passthrough: true,
				})
				_response: unknown,
			) {
				return handler()
			}

			@Route({
				description: 'Remove',
				method: 'DELETE',
				path: 'one',
				summary: 'Remove',
			})
			remove() {
				return {
					ignored: true,
				}
			}
		}

		const moduleRef = await Test.createTestingModule({
			controllers: [
				OrdersController,
			],
		}).compile()
		const app = moduleRef.createNestApplication()

		app.useGlobalInterceptors(...interceptors)
		app.useGlobalFilters(new AppErrorTransform())
		await app.listen(0)
		apps.push(app)

		return await app.getUrl()
	}

	const apps: {
		close(): Promise<void>
	}[] = []

	afterEach(async () => {
		vi.restoreAllMocks()
		await Promise.all(apps.splice(0).map((app) => app.close()))
	})

	it('strips a key the schema does not name, on 200 and 201', async () => {
		const url = await start(
			() => ({
				id: '1',
				internal_note: 'leak',
			}),
			z.object({
				id: z.string(),
			}),
		)

		expect(await (await fetch(`${url}/orders/one`)).json()).toEqual({
			id: '1',
		})
		expect(
			await (
				await fetch(`${url}/orders/one`, {
					method: 'POST',
				})
			).json(),
		).toEqual({
			id: '1',
		})
	})

	it('answers an entity through its own fields, dates and getters, as JSON', async () => {
		const url = await start(() => new OrderEntity(), order)

		expect(await (await fetch(`${url}/orders/one`)).json()).toEqual({
			created_at: '2026-11-04T10:00:00.000Z',
			label: 'Order o-1',
			order_id: 'o-1',
		})
	})

	it('reads a list of entities and a page of them', async () => {
		const url = await start(
			() => ({
				data: [
					new OrderEntity(),
				],
				meta: {
					total_items: 1,
				},
			}),
			z.object({
				data: z.array(order),
				meta: z.object({
					total_items: z.number(),
				}),
			}),
		)
		const body = (await (await fetch(`${url}/orders/one`)).json()) as {
			data: Record<string, unknown>[]
		}

		expect(Object.keys(body.data[0] ?? {}).sort()).toEqual([
			'created_at',
			'label',
			'order_id',
		])
	})

	it('accepts a Date or a toJSON where the schema expects their wire form', async () => {
		const url = await start(
			() => ({
				at: new Date('2026-11-04T10:00:00.000Z'),
				price: new Money(10),
			}),
			z.object({
				at: z.string(),
				price: z.string(),
			}),
		)

		expect(await (await fetch(`${url}/orders/one`)).json()).toEqual({
			at: '2026-11-04T10:00:00.000Z',
			price: '10 cents',
		})
	})

	it('answers a loud 500 for what the schema refuses, and logs the cause', async () => {
		const error = vi
			.spyOn(Logger.prototype, 'error')
			.mockImplementation(() => undefined)
		const url = await start(
			() => ({
				id: 7,
			}),
			z.object({
				id: z.string(),
			}),
		)
		const response = await fetch(`${url}/orders/one`)
		const text = await response.text()

		expect(response.status).toBe(500)
		expect(text).not.toContain('schema')
		expect(String(error.mock.calls[0]?.[0])).toContain(
			'GET one answered what its 200 schema refuses: invalid_type',
		)
	})

	it('logs the route, the status and the codes: no record key, no refine message', async () => {
		const error = vi
			.spyOn(Logger.prototype, 'error')
			.mockImplementation(() => undefined)
		const url = await start(
			() => ({
				'victim@corp.com': 'x',
			}),
			z.record(
				z.string(),
				z.number().refine(() => false, {
					error: 'bad victim@corp.com',
				}),
			),
		)

		expect((await fetch(`${url}/orders/one`)).status).toBe(500)
		expect(JSON.stringify(error.mock.calls.map(String))).not.toContain('victim')
	})

	it('resolves a Date per value, not by the whole tree', async () => {
		const at = new Date('2026-11-04T10:00:00.000Z')
		const url = await start(
			() => ({
				a: at,
				b: at,
				list: [
					{
						c: at,
						d: at,
					},
				],
			}),
			z.object({
				a: z.date(),
				b: z.string(),
				list: z.array(
					z.object({
						c: z.string(),
						d: z.date(),
					}),
				),
			}),
		)
		const iso = at.toISOString()

		expect(await (await fetch(`${url}/orders/one`)).json()).toEqual({
			a: iso,
			b: iso,
			list: [
				{
					c: iso,
					d: iso,
				},
			],
		})
	})

	it('reads an entity that only offers toJSON, and leaves the original alone', async () => {
		const entity = new OrderEntity()
		const url = await start(
			() => ({
				order: entity,
			}),
			z.object({
				order: z.object({
					created_at: z.string(),
					label: z.string(),
				}),
			}),
		)

		expect(await (await fetch(`${url}/orders/one`)).json()).toEqual({
			order: {
				created_at: entity.created_at.toISOString(),
				label: 'Order o-1',
			},
		})
		expect(entity.created_at).toBeInstanceOf(Date)
	})

	it('reads a class instance where the schema wants a plain record', async () => {
		class Settings {
			theme = 'dark'
		}

		const url = await start(
			() => new Settings(),
			z.record(z.string(), z.string()),
		)

		expect(await (await fetch(`${url}/orders/one`)).json()).toEqual({
			theme: 'dark',
		})
	})

	it('answers a ResponseSchemaError for a circular value, not a TypeError', async () => {
		const error = vi
			.spyOn(Logger.prototype, 'error')
			.mockImplementation(() => undefined)
		const url = await start(
			() => {
				const circular: Record<string, unknown> = {
					toJSON() {
						return JSON.stringify(circular)
					},
				}

				return {
					value: circular,
				}
			},
			z.object({
				value: z.string(),
			}),
		)

		expect((await fetch(`${url}/orders/one`)).status).toBe(500)
		expect(error.mock.calls[0]?.[0]).toBeInstanceOf(ResponseSchemaError)
	})

	it('enforces the status the response really has', async () => {
		@Controller({
			path: 'upsert',
			tag: 'Upsert',
		})
		class UpsertController {
			@Route({
				description: 'Upsert',
				method: 'PUT',
				path: 'one',
				responses: {
					200: z.object({
						id: z.string(),
					}),
					201: z.object({
						created: z.boolean(),
						id: z.string(),
					}),
				},
				summary: 'Upsert',
			})
			one(
				@Res({
					passthrough: true,
				})
				response: { status(code: number): void },
			) {
				response.status(201)

				return {
					created: true,
					extra: 'x',
					id: '1',
				}
			}
		}

		const moduleRef = await Test.createTestingModule({
			controllers: [
				UpsertController,
			],
		}).compile()
		const app = moduleRef.createNestApplication()

		await app.listen(0)
		apps.push(app)

		const response = await fetch(`${await app.getUrl()}/upsert/one`, {
			method: 'PUT',
		})

		expect(response.status).toBe(201)
		expect(await response.json()).toEqual({
			created: true,
			id: '1',
		})
	})

	it('runs before the projection, so ?fields= can return part of the schema', async () => {
		const url = await start(
			() => ({
				extra: 'x',
				id: '1',
				name: 'n',
			}),
			z.object({
				id: z.string(),
				name: z.string(),
			}),
		)

		expect(await (await fetch(`${url}/orders/one?fields=id`)).json()).toEqual({
			id: '1',
		})
		expect(
			await (await fetch(`${url}/orders/one?fields=extra`)).json(),
		).toEqual({})
	})

	it('runs before the blacklist, which still has the last word', async () => {
		const url = await start(
			() => ({
				id: '1',
				token: 't',
			}),
			z.object({
				id: z.string(),
				token: z.string(),
			}),
		)

		expect(await (await fetch(`${url}/orders/one`)).json()).toEqual({
			id: '1',
		})
	})

	it('leaves @Res() alone, and reads @Res({ passthrough })', async () => {
		const url = await start(
			() => ({
				extra: 'x',
				id: '1',
			}),
			z.object({
				id: z.string(),
			}),
		)

		expect(await (await fetch(`${url}/orders/raw`)).json()).toEqual({
			anything: true,
		})
		expect(await (await fetch(`${url}/orders/through`)).json()).toEqual({
			id: '1',
		})
	})

	it('leaves a 204 alone, and a file', async () => {
		const url = await start(
			() => new StreamableFile(Buffer.from('bytes')),
			z.object({
				id: z.string(),
			}),
			[],
		)
		const removed = await fetch(`${url}/orders/one`, {
			method: 'DELETE',
		})

		expect(removed.status).toBe(204)
		expect(await (await fetch(`${url}/orders/one`)).text()).toBe('bytes')
	})
})
