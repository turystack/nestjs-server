import 'reflect-metadata'

import {
	Controller,
	Get,
	type INestApplication,
	Logger,
	Module,
	Post,
} from '@nestjs/common'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { ACCESS_LOG_MESSAGE } from '@/access-log.middleware.js'
import { Server } from '@/server.factory.js'

import {
	createRequestSchema,
	Request,
	type RequestInput,
} from '@/decorators/request.decorator.js'

/** Echoes the IP `@Request()` resolved. */
@Controller('whoami')
class WhoAmIController {
	@Get()
	read(@Request() request: RequestInput) {
		return {
			ip: request.ip,
		}
	}
}

@Module({
	controllers: [
		WhoAmIController,
	],
})
class WhoAmIModule {}

const options = {
	description: 'd',
	port: 0,
	title: 'Request IP',
}

describe('@Request() ip (e2e, trust proxy of Server.create)', () => {
	let app: INestApplication | undefined

	afterEach(async () => {
		await app?.close()
		app = undefined
	})

	const ipOf = async (headers: Record<string, string> = {}) => {
		const response = await fetch(`${await app?.getUrl()}/api/whoami`, {
			headers,
		})

		expect(response.status).toBe(200)

		return (
			(await response.json()) as {
				ip: string | null
			}
		).ip
	}

	it('ignores forged leading x-forwarded-for entries: returns the last trusted hop', async () => {
		app = await Server.create(WhoAmIModule, options)

		expect(
			await ipOf({
				'x-forwarded-for': '6.6.6.6, 7.7.7.7, 203.0.113.8',
			}),
		).toBe('203.0.113.8')
		expect(
			await ipOf({
				'x-forwarded-for': '203.0.113.7',
			}),
		).toBe('203.0.113.7')
	})

	it('returns the socket address when no x-forwarded-for is sent', async () => {
		app = await Server.create(WhoAmIModule, options)

		const ip = await ipOf()

		expect(ip).toMatch(/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/)
	})

	it('agrees with the access log ip_address on the same request', async () => {
		const written: unknown[] = []
		const spy = vi
			.spyOn(Logger.prototype, 'log')
			.mockImplementation((message: unknown, line?: unknown) => {
				if (message === ACCESS_LOG_MESSAGE) {
					written.push(line)
				}
			})

		try {
			app = await Server.create(WhoAmIModule, options)

			const ip = await ipOf({
				'x-forwarded-for': '6.6.6.6, 203.0.113.9',
			})
			await vi.waitFor(() => expect(written).toHaveLength(1))

			expect(ip).toBe('203.0.113.9')
			expect(written[0]).toMatchObject({
				ip_address: ip,
			})
		} finally {
			spy.mockRestore()
		}
	})
})

const withBody = createRequestSchema({
	body: z.object({
		name: z.string(),
	}),
})

/** One route that reads only the raw bytes, as a signed webhook; one that validates its body. */
@Controller('bodies')
class BodiesController {
	@Post('raw')
	raw(@Request() request: RequestInput) {
		return {
			body: request.body ?? null,
			raw: request.rawBody?.toString('utf8') ?? null,
		}
	}

	@Post('named')
	named(@Request(withBody) request: RequestInput<typeof withBody>) {
		return request.body
	}
}

@Module({
	controllers: [
		BodiesController,
	],
})
class BodiesModule {}

describe('a body that is not JSON (e2e, json parser of Server.create)', () => {
	let app: INestApplication | undefined

	afterEach(async () => {
		await app?.close()
		app = undefined
	})

	const post = async (path: string, body: string) =>
		fetch(`${await app?.getUrl()}/api/bodies/${path}`, {
			body,
			headers: {
				'content-type': 'application/json',
			},
			method: 'POST',
		})

	it('reaches the route with no body and its raw bytes, so the route decides the answer', async () => {
		app = await Server.create(BodiesModule, options)

		const response = await post('raw', 'not json at all')

		expect(response.status).toBe(201)
		expect(await response.json()).toEqual({
			body: null,
			raw: 'not json at all',
		})
	})

	it('answers the validation 400 of the route body schema, never the parser error', async () => {
		app = await Server.create(BodiesModule, options)

		const garbage = await post('named', 'not json at all')
		const valid = await post(
			'named',
			JSON.stringify({
				name: 'Ana',
			}),
		)

		expect(garbage.status).toBe(400)
		expect(await garbage.json()).toMatchObject({
			code: 'validation.invalid_payload',
		})
		expect(valid.status).toBe(201)
		expect(await valid.json()).toEqual({
			name: 'Ana',
		})
	})
})
