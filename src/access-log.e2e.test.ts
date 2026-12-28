import 'reflect-metadata'

import { request as httpRequest } from 'node:http'

import {
	Body,
	ConsoleLogger,
	Controller,
	Get,
	type INestApplication,
	Inject,
	Logger,
	type MiddlewareConsumer,
	Module,
	type NestModule,
	Param,
	Post,
	RequestMethod,
} from '@nestjs/common'
import { ConflictError, NotFoundError } from '@turystack/exceptions'
import { ContextModule, ContextService } from '@turystack/nestjs-context'
import { LoggerModule } from '@turystack/nestjs-logger'
import { createZodDto } from 'nestjs-zod'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
	ACCESS_LOG_MESSAGE,
	accessLogLevel,
	CLIENT_CLOSED_REQUEST,
	clientFieldsOf,
	clientIpOf,
	UNMATCHED_ROUTE,
	USER_AGENT_MAX_LENGTH,
} from '@/access-log.middleware.js'
import { CORRELATION_ID_HEADER } from '@/correlation.middleware.js'
import { Server } from '@/server.factory.js'

class CreateNoteBody extends createZodDto(
	z.object({
		title: z.string().min(1),
	}),
) {}

/** A lock refusal: its key is an operator field, logged by the filter. */
class BusyError extends ConflictError {
	readonly key = 'note:n-1'

	constructor() {
		super('The resource is busy.', undefined, 'lock.not_acquired')
	}
}

@Controller('organizations/:organization_id/notes')
class NoteController {
	constructor(
		@Inject(ContextService) private readonly contextService: ContextService,
	) {}

	@Get(':note_id')
	read(
		@Param('organization_id') organizationId: string,
		@Param('note_id') noteId: string,
	) {
		// What the access guard does once the token is read.
		this.contextService.setActor({
			id: 'user-1',
			organizationId,
		})

		return {
			note_id: noteId,
		}
	}

	@Post()
	create(@Body() body: CreateNoteBody) {
		return body
	}

	@Get(':note_id/missing')
	missing() {
		throw new NotFoundError('Note not found', undefined, 'note.not_found')
	}

	@Get(':note_id/busy')
	busy() {
		throw new BusyError()
	}

	@Get(':note_id/broken')
	broken() {
		throw new TypeError('boom')
	}

	@Get(':note_id/slow')
	async slow() {
		await new Promise((resolve) => setTimeout(resolve, 300))

		return {}
	}
}

@Module({
	controllers: [
		NoteController,
	],
	imports: [
		ContextModule.register(),
		LoggerModule.register({
			adapter: 'cloudwatch',
			cloudwatch: {
				mode: 'stdout',
				service: 'api',
			},
			level: 'debug',
		}),
	],
})
class LoggedModule {}

@Module({
	controllers: [
		NoteController,
	],
	imports: [
		ContextModule.register(),
	],
})
class ConsoleModule {}

/**
 * A middleware applied to every path, as the test audience applies its own:
 * Nest registers it as an Express route, whose path would stay on a request
 * no route answers.
 */
@Module({
	imports: [
		LoggedModule,
	],
})
class EveryPathMiddlewareModule implements NestModule {
	configure(consumer: MiddlewareConsumer): void {
		consumer
			.apply((_request: unknown, _response: unknown, next: () => void) =>
				next(),
			)
			.forRoutes({
				method: RequestMethod.ALL,
				path: '{*path}',
			})
	}
}

const options = {
	description: 'd',
	port: 0,
	title: 'Access',
}

const accessLines = (lines: Record<string, unknown>[]) =>
	lines.filter((line) => line.message === ACCESS_LOG_MESSAGE)

describe('accessLogLevel', () => {
	it('is info for 2xx and 3xx, warn for 4xx, error for 5xx', () => {
		expect(
			[
				200,
				204,
				301,
				304,
				400,
				404,
				499,
				500,
				503,
			].map(accessLogLevel),
		).toEqual([
			'log',
			'log',
			'log',
			'log',
			'warn',
			'warn',
			'warn',
			'error',
			'error',
		])
	})
})

describe('clientIpOf', () => {
	it('is request.ip as Express resolved it, undefined without an address', () => {
		expect(
			clientIpOf({
				ip: '203.0.113.8',
			}),
		).toBe('203.0.113.8')
		expect(
			clientIpOf({
				ip: undefined,
			}),
		).toBeUndefined()
		expect(
			clientIpOf({
				ip: '',
			}),
		).toBeUndefined()
	})
})

describe('clientFieldsOf', () => {
	const requestOf = (ip: string | undefined, userAgent?: string | string[]) =>
		({
			headers:
				userAgent === undefined
					? {}
					: {
							'user-agent': userAgent,
						},
			ip,
		}) as never

	it('writes the IP and the user agent as the request has them', () => {
		expect(clientFieldsOf(requestOf('203.0.113.7', 'curl/8.7.1'))).toEqual({
			ip_address: '203.0.113.7',
			user_agent: 'curl/8.7.1',
		})
	})

	it('leaves out what the request lacks, an empty user agent included', () => {
		expect(clientFieldsOf(requestOf(undefined))).toEqual({})
		expect(clientFieldsOf(requestOf(undefined, ''))).toEqual({})
	})

	it('cuts a user agent longer than the limit', () => {
		const written = clientFieldsOf(
			requestOf('::1', 'x'.repeat(USER_AGENT_MAX_LENGTH + 100)),
		)

		expect(written.user_agent).toHaveLength(USER_AGENT_MAX_LENGTH)
	})

	it('reads a header given as a list by its first value', () => {
		expect(
			clientFieldsOf(
				requestOf('::1', [
					'first/1.0',
					'second/2.0',
				]),
			),
		).toEqual({
			ip_address: '::1',
			user_agent: 'first/1.0',
		})
	})
})

/**
 * Through the real `Server.create`: the access line is on with no wiring, one
 * per request, a summary that never carries the URL, its parameters, the query
 * or the body — and that names the client by its IP and user agent.
 */
describe('the access log (e2e, Server.create)', () => {
	let app: INestApplication | undefined
	let lines: Record<string, unknown>[]

	beforeEach(() => {
		lines = []

		const stdout = process.stdout.write.bind(process.stdout)
		vi.spyOn(process.stdout, 'write').mockImplementation((chunk, ...rest) => {
			const text = String(chunk)
			const isJsonLine = text.startsWith('{')

			if (isJsonLine) {
				for (const line of text.split('\n').filter(Boolean)) {
					lines.push(JSON.parse(line) as Record<string, unknown>)
				}

				return true
			}

			return stdout(chunk as string, ...(rest as []))
		})
	})

	afterEach(async () => {
		await app?.close()
		app = undefined
		Logger.overrideLogger(new ConsoleLogger())
		vi.restoreAllMocks()
	})

	/** The access lines written once the response is in: `finish` comes after. */
	const settled = async () => {
		await new Promise((resolve) => setTimeout(resolve, 20))

		return accessLines(lines)
	}

	it('writes exactly one info line per request, with the route template, the actor and the client', async () => {
		app = await Server.create(LoggedModule, options)
		const response = await fetch(
			`${await app.getUrl()}/api/organizations/org-7/notes/n-42?search=maria@example.com&token=S3CR3T`,
			{
				headers: {
					[CORRELATION_ID_HEADER]: 'req-access-1',
					'user-agent': 'Mozilla/5.0 (Macintosh) Chrome/128.0',
				},
			},
		)

		expect(response.status).toBe(200)

		const written = await settled()

		expect(written).toEqual([
			{
				actor_id: 'user-1',
				context: 'Http',
				duration_milliseconds: expect.any(Number),
				ip_address: expect.stringMatching(/127\.0\.0\.1|::1/),
				level: 'info',
				message: ACCESS_LOG_MESSAGE,
				method: 'GET',
				organization_id: 'org-7',
				request_id: 'req-access-1',
				route: '/api/organizations/:organization_id/notes/:note_id',
				service: 'api',
				status_code: 200,
				timestamp: expect.any(String),
				user_agent: 'Mozilla/5.0 (Macintosh) Chrome/128.0',
			},
		])

		// The path and the query stay out whole: a secret rides in them under
		// any name (`:code`, `?code=`), and the redact masks only keys it knows.
		const text = JSON.stringify(lines)

		expect(text).not.toContain('search=')
		expect(text).not.toContain('S3CR3T')
		expect(text).not.toContain('n-42')
	})

	it('never writes the body, and logs a validation 400 at warn with its code', async () => {
		app = await Server.create(LoggedModule, options)
		const response = await fetch(
			`${await app.getUrl()}/api/organizations/org-7/notes`,
			{
				body: JSON.stringify({
					password: 'hunter2',
					title: '',
				}),
				headers: {
					'content-type': 'application/json',
				},
				method: 'POST',
			},
		)

		expect(response.status).toBe(400)

		const written = await settled()

		expect(written).toEqual([
			expect.objectContaining({
				code: 'validation.invalid_payload',
				level: 'warn',
				method: 'POST',
				route: '/api/organizations/:organization_id/notes',
				status_code: 400,
			}),
		])
		expect(JSON.stringify(lines)).not.toContain('hunter2')
		// The body is never logged; what the 400 answered beside the envelope
		// (`errors[]`) is, on the filter's line.
		expect(lines.filter((line) => line.context === 'Exceptions')).toEqual([
			expect.objectContaining({
				code: 'validation.invalid_payload',
				level: 'warn',
				metadata: {
					errors: [
						expect.objectContaining({
							path: 'title',
						}),
					],
				},
				status_code: 400,
			}),
		])
	})

	it('writes an unknown path as the placeholder, never the raw path', async () => {
		app = await Server.create(LoggedModule, options)
		const response = await fetch(
			`${await app.getUrl()}/api/users/maria@example.com/secret-path?x=1`,
		)

		expect(response.status).toBe(404)

		const written = await settled()

		expect(written).toEqual([
			expect.objectContaining({
				code: 'NOT_FOUND',
				level: 'warn',
				route: UNMATCHED_ROUTE,
				status_code: 404,
			}),
		])
		expect(JSON.stringify(lines)).not.toContain('secret-path')
	})

	it('writes the placeholder, not the path of a middleware route, when no route answers', async () => {
		app = await Server.create(EveryPathMiddlewareModule, options)
		const base = await app.getUrl()

		await fetch(`${base}/api/nowhere/maria@example.com`)
		await fetch(`${base}/api/organizations/org-7/notes/n-3`)

		expect(
			(await settled()).map((line) => [
				line.route,
				line.status_code,
			]),
		).toEqual([
			[
				UNMATCHED_ROUTE,
				404,
			],
			[
				'/api/organizations/:organization_id/notes/:note_id',
				200,
			],
		])
	})

	it('writes the OpenAPI document the factory mounts by its fixed path', async () => {
		app = await Server.create(EveryPathMiddlewareModule, options)
		const response = await fetch(`${await app.getUrl()}/api/openapi?x=1`)

		expect(response.status).toBe(200)
		expect(await settled()).toEqual([
			expect.objectContaining({
				level: 'info',
				route: '/api/openapi',
				status_code: 200,
			}),
		])
	})

	it('writes the last x-forwarded-for hop: the one proxy trusted, never an earlier hop', async () => {
		app = await Server.create(LoggedModule, options)
		const base = `${await app.getUrl()}/api/organizations/org-7/notes/n-1`

		await fetch(base, {
			headers: {
				'x-forwarded-for': '203.0.113.7',
			},
		})
		await fetch(base, {
			headers: {
				'x-forwarded-for': '198.51.100.66, 203.0.113.8',
			},
		})

		expect((await settled()).map((line) => line.ip_address)).toEqual([
			'203.0.113.7',
			'203.0.113.8',
		])
	})

	it('leaves user_agent out when the client sent none', async () => {
		app = await Server.create(LoggedModule, options)
		const url = new URL(
			`${await app.getUrl()}/api/organizations/org-7/notes/n-1`,
		)

		await new Promise<void>((resolve, reject) => {
			const request = httpRequest(
				{
					headers: {},
					// `URL` keeps an IPv6 host in brackets; `http.request` wants it bare.
					host: url.hostname.replace(/^\[|\]$/g, ''),
					path: url.pathname,
					port: url.port,
				},
				(response) => {
					response.resume()
					response.on('end', resolve)
				},
			)
			request.on('error', reject)
			request.end()
		})

		const written = await settled()

		expect(written).toEqual([
			expect.objectContaining({
				ip_address: expect.any(String),
				status_code: 200,
			}),
		])
		expect(written[0]).not.toHaveProperty('user_agent')
	})

	it('leaves /health out', async () => {
		app = await Server.create(LoggedModule, options)
		const response = await fetch(`${await app.getUrl()}/health`)

		expect(response.status).toBe(200)
		expect(await settled()).toEqual([])
	})

	it('keeps one line per AppError below 500: the access line, unless the filter has operator fields', async () => {
		app = await Server.create(LoggedModule, options)
		const base = `${await app.getUrl()}/api/organizations/org-7/notes/n-1`

		await fetch(`${base}/missing`)
		const missing = await settled()

		expect(missing).toEqual([
			expect.objectContaining({
				code: 'note.not_found',
				level: 'warn',
				route: '/api/organizations/:organization_id/notes/:note_id/missing',
				status_code: 404,
			}),
		])
		expect(lines.filter((line) => line.context === 'Exceptions')).toEqual([])

		await fetch(`${base}/busy`)
		await settled()

		// The detail: the lock key only the filter's line can carry.
		expect(lines.filter((line) => line.context === 'Exceptions')).toEqual([
			expect.objectContaining({
				code: 'lock.not_acquired',
				key: 'note:n-1',
				level: 'warn',
			}),
		])
		expect(accessLines(lines)).toHaveLength(2)
	})

	it('logs a 500 at error: the filter keeps the stack, the access line the summary', async () => {
		app = await Server.create(LoggedModule, options)
		const response = await fetch(
			`${await app.getUrl()}/api/organizations/org-7/notes/n-1/broken`,
		)

		expect(response.status).toBe(500)

		const written = await settled()

		expect(written).toEqual([
			expect.objectContaining({
				code: 'INTERNAL_SERVER_ERROR',
				level: 'error',
				status_code: 500,
			}),
		])
		expect(written[0]).not.toHaveProperty('stack')
		expect(lines.filter((line) => line.context === 'Exceptions')).toEqual([
			expect.objectContaining({
				error: expect.objectContaining({
					stack: expect.stringContaining('TypeError'),
				}),
				level: 'error',
			}),
		])
	})

	it('writes one aborted line when the client goes away first', async () => {
		app = await Server.create(LoggedModule, options)
		const controller = new AbortController()
		const request = fetch(
			`${await app.getUrl()}/api/organizations/org-7/notes/n-1/slow`,
			{
				signal: controller.signal,
			},
		).catch(() => undefined)

		await new Promise((resolve) => setTimeout(resolve, 100))
		controller.abort()
		await request
		await new Promise((resolve) => setTimeout(resolve, 400))

		expect(accessLines(lines)).toEqual([
			expect.objectContaining({
				aborted: true,
				// Read on arrival: the socket of a client gone has no address.
				ip_address: expect.any(String),
				level: 'warn',
				route: '/api/organizations/:organization_id/notes/:note_id/slow',
				status_code: CLIENT_CLOSED_REQUEST,
			}),
		])
	})

	it('without LoggerModule, prints the line through Nest’s console with the request context', async () => {
		const printed: unknown[][] = []

		for (const level of [
			'log',
			'warn',
			'error',
		] as const) {
			vi.spyOn(ConsoleLogger.prototype, level).mockImplementation(
				(...parameters: unknown[]) => {
					printed.push(parameters)
				},
			)
		}

		app = await Server.create(ConsoleModule, options)
		await fetch(`${await app.getUrl()}/api/organizations/org-7/notes/n-9?q=1`, {
			headers: {
				[CORRELATION_ID_HEADER]: 'req-console-1',
				'user-agent': 'curl/8.7.1',
			},
		})
		await new Promise((resolve) => setTimeout(resolve, 20))

		const access = printed.filter(
			(parameters) => parameters[0] === ACCESS_LOG_MESSAGE,
		)

		expect(access).toEqual([
			[
				ACCESS_LOG_MESSAGE,
				expect.objectContaining({
					actor_id: 'user-1',
					ip_address: expect.any(String),
					method: 'GET',
					organization_id: 'org-7',
					request_id: 'req-console-1',
					route: '/api/organizations/:organization_id/notes/:note_id',
					status_code: 200,
					user_agent: 'curl/8.7.1',
				}),
				'Http',
			],
		])
		expect(JSON.stringify(access)).not.toContain('q=1')
	})
})
