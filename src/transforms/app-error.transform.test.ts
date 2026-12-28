import type { ArgumentsHost } from '@nestjs/common'
import {
	BadRequestException,
	ConsoleLogger,
	HttpException,
	Logger,
	NotFoundException,
	ServiceUnavailableException,
} from '@nestjs/common'
import { markLogged } from '@turystack/exceptions'
import { createRedactor, REDACTED } from '@turystack/nestjs-logger'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CORRELATION_ID_HEADER } from '@/correlation.middleware.js'

import {
	AppErrorTransform,
	DEBUG_LOGGED_CODES,
	statusCategoryCode,
} from '@/transforms/app-error.transform.js'

class FakeAppError extends Error {
	readonly statusCode: number
	readonly code: string
	readonly metadata?: Record<string, unknown>

	constructor(
		message: string,
		statusCode: number,
		code: string,
		metadata?: Record<string, unknown>,
	) {
		super(message)
		this.statusCode = statusCode
		this.code = code
		this.metadata = metadata
	}
}

const createHost = (headersSent = false) => {
	const response = {
		headersSent,
		json: vi.fn(),
		status: vi.fn(),
	}
	response.status.mockReturnValue(response)

	const host = {
		switchToHttp: () => ({
			getResponse: () => response,
		}),
	} as unknown as ArgumentsHost

	return {
		host,
		response,
	}
}

describe('AppErrorTransform', () => {
	it('maps an AppError-shaped exception to { status_code, code, message, ...metadata }', () => {
		const { host, response } = createHost()

		new AppErrorTransform().catch(
			new FakeAppError('Not found', 404, 'order.not_found', {
				resource_id: 'ord-1',
			}),
			host,
		)

		expect(response.status).toHaveBeenCalledWith(404)
		expect(response.json).toHaveBeenCalledWith({
			code: 'order.not_found',
			message: 'Not found',
			resource_id: 'ord-1',
			status_code: 404,
		})
	})

	it('does not let metadata override code/message/status', () => {
		const { host, response } = createHost()

		new AppErrorTransform().catch(
			new FakeAppError('Not found', 404, 'order.not_found', {
				code: 'spoofed',
				message: 'spoofed',
			}),
			host,
		)

		expect(response.json).toHaveBeenCalledWith({
			code: 'order.not_found',
			message: 'Not found',
			status_code: 404,
		})
	})

	it('keeps a code an HttpException body already carries', () => {
		const { host, response } = createHost()

		new AppErrorTransform().catch(
			new HttpException(
				{
					code: 'validation.invalid_payload',
					errors: [],
					message: 'Invalid payload',
					statusCode: 400,
				},
				400,
			),
			host,
		)

		expect(response.json).toHaveBeenCalledWith({
			code: 'validation.invalid_payload',
			errors: [],
			message: 'Invalid payload',
			status_code: 400,
		})
	})

	it('gives an HttpException body without a code its category code', () => {
		const { host, response } = createHost()

		new AppErrorTransform().catch(
			new HttpException(
				{
					message: 'Unauthorized.',
					statusCode: 401,
				},
				401,
			),
			host,
		)

		expect(response.status).toHaveBeenCalledWith(401)
		expect(response.json).toHaveBeenCalledWith({
			code: 'UNAUTHORIZED',
			message: 'Unauthorized.',
			status_code: 401,
		})
	})

	it('wraps a string HttpException response into an object body', () => {
		const { host, response } = createHost()

		new AppErrorTransform().catch(new HttpException('Forbidden', 403), host)

		expect(response.json).toHaveBeenCalledWith({
			code: 'FORBIDDEN',
			message: 'Forbidden',
			status_code: 403,
		})
	})

	it('returns a plain 500 for unknown errors', () => {
		const { host, response } = createHost()

		new AppErrorTransform().catch(new Error('boom'), host)

		expect(response.status).toHaveBeenCalledWith(500)
		expect(response.json).toHaveBeenCalledWith({
			code: 'INTERNAL_SERVER_ERROR',
			message: 'Internal Server Error',
			status_code: 500,
		})
	})

	it('does not let metadata override the status in the body', () => {
		const { host, response } = createHost()

		new AppErrorTransform().catch(
			new FakeAppError('Not found', 404, 'order.not_found', {
				status_code: 200,
			}),
			host,
		)

		expect(response.json).toHaveBeenCalledWith({
			code: 'order.not_found',
			message: 'Not found',
			status_code: 404,
		})
	})

	it('gives a non-object HttpException response a message and a status', () => {
		const { host, response } = createHost()
		const exception = new HttpException('Teapot', 418)
		Object.defineProperty(exception, 'getResponse', {
			value: () => null,
		})

		new AppErrorTransform().catch(exception, host)

		expect(response.json).toHaveBeenCalledWith({
			code: 'BAD_REQUEST',
			message: 'Teapot',
			status_code: 418,
		})
	})

	it('no body leaves with a camelCase key: every top-level key is snake_case', () => {
		const { host, response } = createHost()

		new AppErrorTransform().catch(new NotFoundException(), host)
		new AppErrorTransform().catch(
			new HttpException(
				{
					errorCode: 'X',
					HTTPStatus: 'teapot',
					retryAfter: 3,
				},
				409,
			),
			host,
		)
		new AppErrorTransform().catch(
			new FakeAppError('Not found', 404, 'order.not_found'),
			host,
		)
		new AppErrorTransform().catch(new Error('boom'), host)

		const bodies = response.json.mock.calls.map(([body]) => body)

		expect(bodies[0]).toEqual({
			code: 'NOT_FOUND',
			message: 'Not Found',
			status_code: 404,
		})
		expect(bodies[1]).toEqual({
			code: 'CONFLICT',
			error_code: 'X',
			http_status: 'teapot',
			retry_after: 3,
			status_code: 409,
		})
		for (const body of bodies) {
			expect(body).toHaveProperty('status_code')
			for (const key of Object.keys(body)) {
				expect(key).toMatch(/^[a-z0-9_]+$/)
			}
		}
	})

	it('keeps the snake_case key when a camelCase twin would land on it', () => {
		const { host, response } = createHost()

		new AppErrorTransform().catch(
			new HttpException(
				{
					retry_after: 5,
					retryAfter: 3,
				},
				429,
			),
			host,
		)

		expect(response.json).toHaveBeenCalledWith({
			code: 'TOO_MANY_REQUESTS',
			retry_after: 5,
			status_code: 429,
		})
	})

	it("drops Nest's reason phrase `error`: code already says it", () => {
		const { host, response } = createHost()

		new AppErrorTransform().catch(new NotFoundException('Cannot GET /x'), host)

		expect(response.json).toHaveBeenCalledWith({
			code: 'NOT_FOUND',
			message: 'Cannot GET /x',
			status_code: 404,
		})
	})

	it('does not mutate the HttpException body it reads', () => {
		const { host } = createHost()
		const body = {
			message: 'Gone',
			statusCode: 410,
		}

		new AppErrorTransform().catch(new HttpException(body, 410), host)

		expect(body).toEqual({
			message: 'Gone',
			statusCode: 410,
		})
	})

	describe('internal detail', () => {
		afterEach(() => {
			vi.restoreAllMocks()
		})

		class LockedError extends FakeAppError {
			readonly key = 'order:ord-1:payment'

			constructor() {
				super('The resource is busy.', 409, 'lock.not_acquired')
			}
		}

		const spyLevels = () => ({
			debug: vi
				.spyOn(Logger.prototype, 'debug')
				.mockImplementation(() => undefined),
			error: vi
				.spyOn(Logger.prototype, 'error')
				.mockImplementation(() => undefined),
			warn: vi
				.spyOn(Logger.prototype, 'warn')
				.mockImplementation(() => undefined),
		})

		it('keeps a plain field of the error out of the body and puts it in the warn line', () => {
			const { warn } = spyLevels()
			const { host, response } = createHost()

			new AppErrorTransform().catch(new LockedError(), host)

			expect(response.json).toHaveBeenCalledWith({
				code: 'lock.not_acquired',
				message: 'The resource is busy.',
				status_code: 409,
			})
			expect(JSON.stringify(response.json.mock.calls[0])).not.toContain(
				'order:ord-1',
			)
			expect(warn).toHaveBeenCalledWith({
				code: 'lock.not_acquired',
				key: 'order:ord-1:payment',
				message: 'The resource is busy.',
				name: 'Error',
				status_code: 409,
			})
		})

		it('writes the metadata whole under its own key: the line says what the body answered', () => {
			const { warn } = spyLevels()
			const { host, response } = createHost()

			new AppErrorTransform().catch(
				new FakeAppError('Already registered', 409, 'iam.already_registered', {
					email: 'maria@example.com',
				}),
				host,
			)

			expect(response.json).toHaveBeenCalledWith({
				code: 'iam.already_registered',
				email: 'maria@example.com',
				message: 'Already registered',
				status_code: 409,
			})
			expect(warn).toHaveBeenCalledTimes(1)
			expect(warn.mock.calls[0]?.[0]).toEqual({
				code: 'iam.already_registered',
				message: 'Already registered',
				metadata: {
					email: 'maria@example.com',
				},
				name: 'Error',
				status_code: 409,
			})
		})

		it('writes the metadata at error too, nested beside the plain fields, a metadata `code` included', () => {
			const { error } = spyLevels()
			const { host } = createHost()

			class RenderError extends FakeAppError {
				readonly template = 'welcome'

				constructor() {
					super('Could not render.', 500, 'email.render_failed', {
						code: 'spoofed',
						recipient_id: 'usr-1',
					})
				}
			}

			const failure = new RenderError()

			new AppErrorTransform().catch(failure, host)

			expect(error).toHaveBeenCalledWith({
				code: 'email.render_failed',
				message: 'Could not render.',
				metadata: {
					code: 'spoofed',
					recipient_id: 'usr-1',
				},
				name: 'Error',
				stack: failure.stack,
				status_code: 500,
				template: 'welcome',
			})
		})

		it('writes no metadata key when the error has none, or an empty one', () => {
			const { warn } = spyLevels()
			const { host } = createHost()

			new AppErrorTransform().catch(
				new FakeAppError('Not found', 404, 'order.not_found'),
				host,
			)
			new AppErrorTransform().catch(
				new FakeAppError('Not found', 404, 'order.not_found', {}),
				host,
			)

			expect(warn.mock.calls[0]?.[0]).not.toHaveProperty('metadata')
			expect(warn.mock.calls[1]?.[0]).not.toHaveProperty('metadata')
		})

		it('with the access log, logs an AppError below 500 that carries metadata, and leaves a bare one to the access line', () => {
			const { warn } = spyLevels()
			const { host } = createHost()
			const transform = new AppErrorTransform({
				accessLog: true,
			})

			transform.catch(
				new FakeAppError('Not found', 404, 'order.not_found', {}),
				host,
			)

			expect(warn).not.toHaveBeenCalled()

			transform.catch(
				new FakeAppError('Not found', 404, 'order.not_found', {
					order_id: 'ord-1',
				}),
				host,
			)

			expect(warn).toHaveBeenCalledTimes(1)
			expect(warn.mock.calls[0]?.[0]).toEqual({
				code: 'order.not_found',
				message: 'Not found',
				metadata: {
					order_id: 'ord-1',
				},
				name: 'Error',
				status_code: 404,
			})
		})

		it('logs an AppError from 500 up at error, with the stack', () => {
			const { error, warn } = spyLevels()
			const { host } = createHost()
			const failure = new FakeAppError(
				'Could not render.',
				500,
				'email.render_failed',
			)

			new AppErrorTransform().catch(failure, host)

			expect(warn).not.toHaveBeenCalled()
			expect(error).toHaveBeenCalledWith({
				code: 'email.render_failed',
				message: 'Could not render.',
				name: 'Error',
				stack: failure.stack,
				status_code: 500,
			})
		})

		it('logs below 500 at warn, without the stack', () => {
			const { error, warn } = spyLevels()
			const { host } = createHost()

			new AppErrorTransform().catch(
				new FakeAppError('Not found', 404, 'order.not_found'),
				host,
			)

			expect(error).not.toHaveBeenCalled()
			expect(warn.mock.calls[0]?.[0]).not.toHaveProperty('stack')
		})

		it.each([
			502,
			409,
		])(
			'does not log a %i the library already logged, and still answers it',
			(status) => {
				const levels = spyLevels()
				const { host, response } = createHost()
				const failure = markLogged(
					new FakeAppError(
						'The external service failed.',
						status,
						'http.status',
					),
				)

				new AppErrorTransform().catch(failure, host)

				expect(levels.error).not.toHaveBeenCalled()
				expect(levels.warn).not.toHaveBeenCalled()
				expect(levels.debug).not.toHaveBeenCalled()
				expect(response.status).toHaveBeenCalledWith(status)
				expect(response.json).toHaveBeenCalledWith({
					code: 'http.status',
					message: 'The external service failed.',
					status_code: status,
				})
			},
		)

		it('logs the metadata of an error the library already logged, without the stack', () => {
			const { error } = spyLevels()
			const { host } = createHost()
			const failure = markLogged(
				new FakeAppError('The external service failed.', 502, 'http.status', {
					email: 'maria@example.com',
					reset_token: 'S3CR3T',
				}),
			)

			new AppErrorTransform({
				redact: createRedactor(),
			}).catch(failure, host)

			expect(error).toHaveBeenCalledTimes(1)
			expect(error.mock.calls[0]?.[0]).toEqual({
				code: 'http.status',
				message: 'The external service failed.',
				metadata: {
					email: 'maria@example.com',
					reset_token: REDACTED,
				},
				name: 'Error',
				status_code: 502,
			})
		})

		it('logs access.unauthorized at debug: an expired token is every request', () => {
			const { debug, error, warn } = spyLevels()
			const { host } = createHost()

			new AppErrorTransform().catch(
				new FakeAppError('Unauthorized.', 401, 'access.unauthorized'),
				host,
			)

			expect(warn).not.toHaveBeenCalled()
			expect(error).not.toHaveBeenCalled()
			expect(debug).toHaveBeenCalledWith({
				code: 'access.unauthorized',
				message: 'Unauthorized.',
				name: 'Error',
				status_code: 401,
			})
			expect(DEBUG_LOGGED_CODES.has('access.unauthorized')).toBe(true)
		})

		it('logs another 401 at warn', () => {
			const { debug, warn } = spyLevels()
			const { host } = createHost()

			new AppErrorTransform().catch(
				new FakeAppError('Invalid grant.', 401, 'oauth.invalid_grant'),
				host,
			)

			expect(debug).not.toHaveBeenCalled()
			expect(warn).toHaveBeenCalledTimes(1)
		})

		it('writes the request_id the response echoes, unless the app logger adds it', () => {
			const { warn } = spyLevels()
			const { host, response } = createHost()
			Object.assign(response, {
				getHeader: (name: string) =>
					name === CORRELATION_ID_HEADER ? 'req-42' : undefined,
			})

			new AppErrorTransform().catch(new LockedError(), host)
			new AppErrorTransform({
				appLogger: true,
			}).catch(new LockedError(), host)

			expect(warn.mock.calls[0]?.[0]).toMatchObject({
				request_id: 'req-42',
			})
			expect(warn.mock.calls[1]?.[0]).not.toHaveProperty('request_id')
		})

		it('keeps a fixed cause, and of an error cause its name and code, never its free-text message', () => {
			const { error } = spyLevels()
			const { host } = createHost()
			const coded = new FakeAppError('Unreachable.', 502, 'http.unreachable')
			coded.cause = 'ECONNREFUSED'
			const wrapped = new FakeAppError('Failed.', 500, 'job.failed')
			// The redact masks by key: a secret inside a sentence has none.
			wrapped.cause = Object.assign(
				new TypeError('password=hunter2 rejected'),
				{
					code: '28P01',
				},
			)

			new AppErrorTransform().catch(coded, host)
			new AppErrorTransform().catch(wrapped, host)

			expect(error.mock.calls[0]?.[0]).toMatchObject({
				cause: 'ECONNREFUSED',
			})
			expect(error.mock.calls[1]?.[0]).toMatchObject({
				cause: 'TypeError',
				cause_code: '28P01',
			})
			expect(JSON.stringify(error.mock.calls)).not.toContain('hunter2')
		})

		it('writes the kind of a cause that is free text or an instance, never its content', () => {
			const { error } = spyLevels()
			const { host } = createHost()
			const sentence = new FakeAppError('Failed.', 500, 'job.failed')
			sentence.cause = 'password=hunter2 rejected'
			const instance = new FakeAppError('Failed.', 500, 'job.failed')
			instance.cause = new (class SdkConfig {
				readonly url = 'https://api.example.com/?access_token=S3CR3T'
			})()

			new AppErrorTransform().catch(sentence, host)
			new AppErrorTransform().catch(instance, host)

			expect(error.mock.calls[0]?.[0]).toMatchObject({
				cause: 'string',
			})
			expect(error.mock.calls[1]?.[0]).toMatchObject({
				cause: 'SdkConfig',
			})
			expect(JSON.stringify(error.mock.calls)).not.toContain('hunter2')
			expect(JSON.stringify(error.mock.calls)).not.toContain('S3CR3T')
		})

		it('keeps a plain object cause whole, through the redact', () => {
			const { error } = spyLevels()
			const { host } = createHost()
			const failure = new FakeAppError('Failed.', 500, 'job.failed')
			failure.cause = {
				email: 'maria@example.com',
				token: 'S3CR3T',
			}

			new AppErrorTransform({
				redact: createRedactor(),
			}).catch(failure, host)

			expect(error.mock.calls[0]?.[0]).toMatchObject({
				cause: {
					email: 'maria@example.com',
					token: REDACTED,
				},
			})
			expect(JSON.stringify(error.mock.calls)).not.toContain('S3CR3T')
		})

		it('masks the line with the redact it is given', () => {
			const { warn } = spyLevels()
			const { host } = createHost()

			class InviteError extends FakeAppError {
				readonly email = 'maria@example.com'
				readonly inviteToken = 'S3CR3T'
				readonly table = 'invite'

				constructor() {
					super('Invite expired.', 410, 'invite.expired')
				}
			}

			new AppErrorTransform({
				redact: createRedactor(),
			}).catch(new InviteError(), host)

			expect(warn.mock.calls[0]?.[0]).toEqual({
				code: 'invite.expired',
				email: 'maria@example.com',
				invite_token: REDACTED,
				message: 'Invite expired.',
				name: 'Error',
				status_code: 410,
				table: 'invite',
			})
		})

		it('masks a secret inside the metadata with the same redact, and keeps its contact fields', () => {
			const { warn } = spyLevels()
			const { host } = createHost()

			new AppErrorTransform({
				redact: createRedactor(),
			}).catch(
				new FakeAppError('Invite expired.', 410, 'invite.expired', {
					email: 'maria@example.com',
					invite_token: 'S3CR3T',
					phone: '+5511999990000',
				}),
				host,
			)

			expect(warn.mock.calls[0]?.[0]).toEqual({
				code: 'invite.expired',
				message: 'Invite expired.',
				metadata: {
					email: 'maria@example.com',
					invite_token: REDACTED,
					phone: '+5511999990000',
				},
				name: 'Error',
				status_code: 410,
			})
			expect(JSON.stringify(warn.mock.calls)).not.toContain('S3CR3T')
		})

		it('at error too, keeps the metadata email in clear and masks the secret beside it', () => {
			const { error } = spyLevels()
			const { host } = createHost()
			const failure = new FakeAppError(
				'Could not send.',
				500,
				'email.send_failed',
				{
					email: 'ana@example.com',
					reset_token: 'S3CR3T',
				},
			)

			new AppErrorTransform({
				redact: createRedactor(),
			}).catch(failure, host)

			expect(error.mock.calls[0]?.[0]).toEqual({
				code: 'email.send_failed',
				message: 'Could not send.',
				metadata: {
					email: 'ana@example.com',
					reset_token: REDACTED,
				},
				name: 'Error',
				stack: failure.stack,
				status_code: 500,
			})
			expect(JSON.stringify(error.mock.calls)).not.toContain('S3CR3T')
		})

		it('drops the metadata with the other fields when the redact throws', () => {
			const { warn } = spyLevels()
			const { host } = createHost()

			new AppErrorTransform({
				redact: () => {
					throw new Error('getter')
				},
			}).catch(
				new FakeAppError('Invite expired.', 410, 'invite.expired', {
					invite_token: 'S3CR3T',
				}),
				host,
			)

			expect(warn.mock.calls[0]?.[0]).toEqual({
				code: 'invite.expired',
				log_error: 'fields dropped: the redact failed',
				message: 'Invite expired.',
				name: 'Error',
				status_code: 410,
			})
		})

		it('writes the plain fields snake_case, never as the class spells them', () => {
			const { warn } = spyLevels()
			const { host } = createHost()

			class BusyError extends FakeAppError {
				readonly lockKey = 'a1b2'
				readonly retryAfterMilliseconds = 250

				constructor() {
					super('The resource is busy.', 409, 'lock.not_acquired')
				}
			}

			new AppErrorTransform().catch(new BusyError(), host)

			expect(warn.mock.calls[0]?.[0]).toEqual({
				code: 'lock.not_acquired',
				lock_key: 'a1b2',
				message: 'The resource is busy.',
				name: 'Error',
				retry_after_milliseconds: 250,
				status_code: 409,
			})
			expect(JSON.stringify(warn.mock.calls)).not.toMatch(
				/lockKey|retryAfterMilliseconds|statusCode/,
			)
		})

		it('keeps only the envelope when the redact throws', () => {
			const { warn } = spyLevels()
			const { host } = createHost()

			new AppErrorTransform({
				redact: () => {
					throw new Error('getter')
				},
			}).catch(new LockedError(), host)

			expect(warn.mock.calls[0]?.[0]).toEqual({
				code: 'lock.not_acquired',
				log_error: 'fields dropped: the redact failed',
				message: 'The resource is busy.',
				name: 'Error',
				status_code: 409,
			})
		})

		/** What body-parser throws: an `http-errors` error, not an HttpException. */
		const parserError = (
			message: string,
			status: number,
			type: string,
			key: 'status' | 'statusCode' = 'status',
		) =>
			Object.assign(new Error(message), {
				expose: status < 500,
				[key]: status,
				type,
			})

		it.each([
			[
				'request entity too large',
				413,
				'entity.too.large',
				'PAYLOAD_TOO_LARGE',
			],
			[
				'unsupported charset "UTF-7"',
				415,
				'charset.unsupported',
				'UNSUPPORTED_MEDIA_TYPE',
			],
			[
				'unsupported content encoding "br"',
				415,
				'encoding.unsupported',
				'UNSUPPORTED_MEDIA_TYPE',
			],
			[
				'signature mismatch',
				403,
				'entity.verify.failed',
				'FORBIDDEN',
			],
		])(
			'answers a body-parser %s with its %i, warn and no stack',
			(message, status, type, code) => {
				const { error, warn } = spyLevels()
				const { host, response } = createHost()

				new AppErrorTransform().catch(parserError(message, status, type), host)

				expect(response.status).toHaveBeenCalledWith(status)
				expect(response.json).toHaveBeenCalledWith({
					code,
					message,
					status_code: status,
				})
				expect(error).not.toHaveBeenCalled()
				expect(warn).toHaveBeenCalledWith({
					code,
					message,
					status_code: status,
					type,
				})
			},
		)

		it('reads a body-parser status from statusCode too', () => {
			spyLevels()
			const { host, response } = createHost()

			new AppErrorTransform().catch(
				parserError(
					'request entity too large',
					413,
					'entity.too.large',
					'statusCode',
				),
				host,
			)

			expect(response.status).toHaveBeenCalledWith(413)
		})

		it.each([
			[
				'a 5xx body-parser error',
				parserError('stream is not readable', 500, 'stream.not.readable'),
			],
			[
				'an unknown type with a 4xx status',
				parserError('nope', 413, 'something.else'),
			],
			[
				'a known type without a status',
				Object.assign(new Error('x'), {
					type: 'entity.too.large',
				}),
			],
		])('keeps %s a logged 500', (_, exception) => {
			const { error } = spyLevels()
			const { host, response } = createHost()

			new AppErrorTransform().catch(exception, host)

			expect(response.status).toHaveBeenCalledWith(500)
			expect(error).toHaveBeenCalledWith(exception)
		})

		it('logs nothing for a bare HttpException below 500, at any level', () => {
			const levels = spyLevels()
			const { host } = createHost()

			new AppErrorTransform().catch(new HttpException('Forbidden', 403), host)
			new AppErrorTransform().catch(new NotFoundException(), host)
			// Nest's router 404 quotes the raw URL: never logged.
			new AppErrorTransform().catch(
				new NotFoundException('Cannot GET /api/reset/TKN1?code=S3CR3T'),
				host,
			)

			expect(levels.debug).not.toHaveBeenCalled()
			expect(levels.warn).not.toHaveBeenCalled()
			expect(levels.error).not.toHaveBeenCalled()
		})

		it('logs what an HttpException body says beside the envelope under metadata, through the redact', () => {
			const { error, warn } = spyLevels()
			const { host, response } = createHost()
			Object.assign(response, {
				getHeader: (name: string) =>
					name === CORRELATION_ID_HEADER ? 'req-9' : undefined,
			})
			const unavailable = new HttpException(
				{
					message: 'Upstream down',
					retryAfter: 5,
				},
				503,
			)

			new AppErrorTransform({
				redact: createRedactor(),
			}).catch(
				new HttpException(
					{
						code: 'validation.invalid_payload',
						errors: [
							{
								code: 'invalid_format',
								message: 'Invalid email',
								path: 'email',
							},
						],
						invite_token: 'S3CR3T',
						message: 'Invalid payload',
					},
					400,
				),
				host,
			)
			new AppErrorTransform().catch(unavailable, host)

			expect(warn.mock.calls[0]?.[0]).toEqual({
				code: 'validation.invalid_payload',
				message: 'Invalid payload',
				metadata: {
					errors: [
						{
							code: 'invalid_format',
							message: 'Invalid email',
							path: 'email',
						},
					],
					invite_token: REDACTED,
				},
				name: 'HttpException',
				request_id: 'req-9',
				status_code: 400,
			})
			expect(error.mock.calls[0]?.[0]).toEqual({
				code: 'SERVICE_UNAVAILABLE',
				message: 'Upstream down',
				metadata: {
					retry_after: 5,
				},
				name: 'HttpException',
				request_id: 'req-9',
				stack: unavailable.stack,
				status_code: 503,
			})
			expect(JSON.stringify(warn.mock.calls)).not.toContain('S3CR3T')
		})

		it('logs an HttpException from 500 up at error with the stack, a bare one too', () => {
			const { error } = spyLevels()
			const { host } = createHost()
			const failure = new ServiceUnavailableException()

			new AppErrorTransform().catch(failure, host)

			expect(error.mock.calls[0]?.[0]).toEqual({
				code: 'SERVICE_UNAVAILABLE',
				message: 'Service Unavailable',
				name: 'ServiceUnavailableException',
				stack: failure.stack,
				status_code: 503,
			})
		})

		it('logs an HttpException below 500 that carries a message of its own', () => {
			const { warn } = spyLevels()
			const { host } = createHost()

			new AppErrorTransform().catch(
				new NotFoundException('Order ord-1 of maria@example.com not found'),
				host,
			)

			expect(warn.mock.calls[0]?.[0]).toEqual({
				code: 'NOT_FOUND',
				message: 'Order ord-1 of maria@example.com not found',
				name: 'NotFoundException',
				status_code: 404,
			})
		})

		it('logs a list as message under metadata.message, the code as the line message', () => {
			const { warn } = spyLevels()
			const { host } = createHost()

			new AppErrorTransform().catch(
				new BadRequestException([
					'email must be an email',
					'name should not be empty',
				]),
				host,
			)

			expect(warn.mock.calls[0]?.[0]).toEqual({
				code: 'BAD_REQUEST',
				message: 'BAD_REQUEST',
				metadata: {
					message: [
						'email must be an email',
						'name should not be empty',
					],
				},
				name: 'BadRequestException',
				status_code: 400,
			})
		})
	})

	describe("on Nest's ConsoleLogger (no LoggerModule)", () => {
		afterEach(() => {
			Logger.overrideLogger(new ConsoleLogger())
			vi.restoreAllMocks()
		})

		const capture = () => {
			const written: string[] = []
			const keep = (chunk: unknown) => {
				written.push(String(chunk))

				return true
			}
			vi.spyOn(process.stdout, 'write').mockImplementation(keep)
			vi.spyOn(process.stderr, 'write').mockImplementation(keep)

			return written
		}

		it('prints the metadata in clear, at warn or at error, given the default redact', () => {
			Logger.overrideLogger(new ConsoleLogger())
			const written = capture()
			const { host } = createHost()

			new AppErrorTransform({
				redact: createRedactor(),
			}).catch(
				new FakeAppError('Already registered', 409, 'iam.already_registered', {
					email: 'maria@example.com',
					phone: '+5511999990000',
				}),
				host,
			)
			new AppErrorTransform({
				redact: createRedactor(),
			}).catch(
				new FakeAppError('Could not send.', 500, 'email.render_failed', {
					email: 'ana@example.com',
					reset_token: 'S3CR3T',
				}),
				host,
			)

			const output = written.join('')

			expect(output).toContain('iam.already_registered')
			expect(output).toContain('email.render_failed')
			expect(output).toContain('maria@example.com')
			expect(output).toContain('+5511999990000')
			expect(output).toContain('ana@example.com')
			expect(output).toContain(REDACTED)
			expect(output).not.toContain('S3CR3T')
		})

		it('prints a contact field of the error in clear and masks its secret, given the default redact', () => {
			Logger.overrideLogger(new ConsoleLogger())
			const written = capture()
			const { host } = createHost()

			class TakenError extends FakeAppError {
				readonly email = 'maria@example.com'
				readonly resetToken = 'S3CR3T'

				constructor() {
					super('Already registered', 409, 'iam.already_registered')
				}
			}

			new AppErrorTransform({
				redact: createRedactor(),
			}).catch(new TakenError(), host)

			const output = written.join('')

			expect(output).toContain('iam.already_registered')
			expect(output).toContain('maria@example.com')
			expect(output).toContain(REDACTED)
			expect(output).not.toContain('S3CR3T')
		})
	})

	describe('Retry-After', () => {
		const createHostWithHeaders = () => {
			const { host, response } = createHost()
			const setHeader = vi.fn()

			Object.assign(response, {
				setHeader,
			})

			return {
				host,
				response,
				setHeader,
			}
		}

		it('writes retry_after as the header, and keeps it and retry_at in the body', () => {
			const { host, response, setHeader } = createHostWithHeaders()

			new AppErrorTransform().catch(
				new FakeAppError('Too many', 429, 'rate_limit.exceeded', {
					retry_after: 30,
					retry_at: '2026-12-08T20:00:30.000Z',
				}),
				host,
			)

			expect(setHeader).toHaveBeenCalledWith('Retry-After', '30')
			expect(response.status).toHaveBeenCalledWith(429)
			expect(response.json).toHaveBeenCalledWith({
				code: 'rate_limit.exceeded',
				message: 'Too many',
				retry_after: 30,
				retry_at: '2026-12-08T20:00:30.000Z',
				status_code: 429,
			})
		})

		it('writes zero, the wait of a window that just ended', () => {
			const { host, setHeader } = createHostWithHeaders()

			new AppErrorTransform().catch(
				new FakeAppError('Busy', 503, 'search.unavailable', {
					retry_after: 0,
				}),
				host,
			)

			expect(setHeader).toHaveBeenCalledWith('Retry-After', '0')
		})

		it('writes nothing for an error with no wait, or one that is no whole number of seconds', () => {
			for (const metadata of [
				undefined,
				{},
				{
					retry_after: '30',
				},
				{
					retry_after: 1.5,
				},
				{
					retry_after: -1,
				},
			]) {
				const { host, setHeader } = createHostWithHeaders()

				new AppErrorTransform().catch(
					new FakeAppError('Too many', 429, 'rate_limit.exceeded', metadata),
					host,
				)

				expect(setHeader).not.toHaveBeenCalled()
			}
		})

		it('answers the body on a response without setHeader', () => {
			const { host, response } = createHost()

			new AppErrorTransform().catch(
				new FakeAppError('Too many', 429, 'rate_limit.exceeded', {
					retry_after: 30,
				}),
				host,
			)

			expect(response.status).toHaveBeenCalledWith(429)
		})
	})

	it('does nothing when headers were already sent', () => {
		const { host, response } = createHost(true)

		new AppErrorTransform().catch(new Error('boom'), host)

		expect(response.status).not.toHaveBeenCalled()
		expect(response.json).not.toHaveBeenCalled()
	})
})

describe('statusCategoryCode', () => {
	it.each([
		[
			400,
			'BAD_REQUEST',
		],
		[
			401,
			'UNAUTHORIZED',
		],
		[
			403,
			'FORBIDDEN',
		],
		[
			404,
			'NOT_FOUND',
		],
		[
			409,
			'CONFLICT',
		],
		[
			413,
			'PAYLOAD_TOO_LARGE',
		],
		[
			422,
			'UNPROCESSABLE_ENTITY',
		],
		[
			429,
			'TOO_MANY_REQUESTS',
		],
		[
			500,
			'INTERNAL_SERVER_ERROR',
		],
		[
			504,
			'GATEWAY_TIMEOUT',
		],
		[
			405,
			'METHOD_NOT_ALLOWED',
		],
		[
			499,
			'BAD_REQUEST',
		],
		[
			599,
			'INTERNAL_SERVER_ERROR',
		],
	])('reads %i as %s', (status, code) => {
		expect(statusCategoryCode(status)).toBe(code)
	})
})
