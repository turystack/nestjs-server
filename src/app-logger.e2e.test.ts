import 'reflect-metadata'

import type { INestApplication } from '@nestjs/common'
import { ConsoleLogger, Controller, Get, Logger } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { ConflictError, InternalServerError } from '@turystack/exceptions'
import { ContextModule } from '@turystack/nestjs-context'
import { LoggerModule } from '@turystack/nestjs-logger'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { loadDefaultRedactor, resolveAppLogger } from '@/app-logger.js'
import {
	CORRELATION_ID_HEADER,
	createCorrelationMiddleware,
} from '@/correlation.middleware.js'

import { AppErrorTransform } from '@/transforms/app-error.transform.js'

class BusyError extends ConflictError {
	readonly key = 'order:ord-1:payment'
	readonly lockKey = 'a1b2'

	constructor() {
		super('The resource is busy.', undefined, 'lock.not_acquired')
	}
}

/**
 * The camelCase keys a JSON line still carries — at its top level, in an error
 * it logs, under `caller_fields`. The log contract is snake_case: none.
 */
const camelKeysOf = (line: Record<string, unknown> | undefined): string[] =>
	[
		line,
		line?.error,
		line?.caller_fields,
	].flatMap((record) =>
		typeof record === 'object' && record !== null
			? Object.keys(record).filter((key) => /[A-Z]/.test(key))
			: [],
	)

/** What `iam.already_registered` of a catalogue looks like: the email in `metadata`. */
class AlreadyRegisteredError extends ConflictError {
	constructor() {
		super(
			'Already registered',
			{
				email: 'maria@example.com',
			},
			'iam.already_registered',
		)
	}
}

/** An invite gone stale: the email in clear beside the secret it carried. */
class InviteExpiredError extends ConflictError {
	constructor() {
		super(
			'Invite expired.',
			{
				email: 'maria@example.com',
				invite_token: 'S3CR3T',
			},
			'invite.expired',
		)
	}
}

/** A send that failed: the recipient in clear beside the reset token. */
class SendFailedError extends InternalServerError {
	constructor() {
		super(
			'Could not send.',
			{
				email: 'ana@example.com',
				reset_token: 'S3CR3T',
			},
			'email.send_failed',
		)
	}
}

@Controller('boom')
class BoomController {
	@Get('busy')
	busy() {
		throw new BusyError()
	}

	@Get('taken')
	taken() {
		throw new AlreadyRegisteredError()
	}

	@Get('invite')
	invite() {
		throw new InviteExpiredError()
	}

	@Get('send')
	send() {
		throw new SendFailedError()
	}

	@Get()
	explode() {
		throw new TypeError('Headers.append: "Bearer S3CR3T" is invalid', {
			cause: {
				token: 'S3CR3T',
			},
		})
	}
}

/**
 * The path `Server.create` wires: correlation middleware, `AppErrorTransform`,
 * and `useLogger` with whatever `resolveAppLogger` finds. An unexpected error
 * must leave one JSON line on stdout — with the request's id and the error —
 * not a plain-text Nest line, nor `{"message":{}}`.
 */
describe('the app logger (e2e)', () => {
	let app: INestApplication | undefined

	afterEach(async () => {
		await app?.close()
		app = undefined
		Logger.overrideLogger(new ConsoleLogger())
		vi.restoreAllMocks()
	})

	async function start(imports: unknown[]) {
		// Nest's own console logger, not the testing one, which drops `warn`.
		const moduleRef = await Test.createTestingModule({
			controllers: [
				BoomController,
			],
			imports: imports as never[],
		})
			.setLogger(new ConsoleLogger())
			.compile()

		app = moduleRef.createNestApplication()

		const correlation = await createCorrelationMiddleware()

		if (correlation) {
			app.use(correlation)
		}

		const logger = await resolveAppLogger(app)

		// As `Server.create` wires it.
		app.useGlobalFilters(
			new AppErrorTransform(
				logger
					? {
							accessLog: true,
							appLogger: true,
						}
					: {
							accessLog: true,
							redact: await loadDefaultRedactor(),
						},
			),
		)

		if (logger) {
			app.useLogger(logger)
		}

		await app.listen(0)

		return {
			logger,
			url: await app.getUrl(),
		}
	}

	it('logs an unexpected 500 as one JSON line with the request_id and the error', async () => {
		const { logger, url } = await start([
			ContextModule.register(),
			LoggerModule.register({
				adapter: 'cloudwatch',
				cloudwatch: {
					mode: 'stdout',
					service: 'api',
				},
			}),
		])
		const written: string[] = []
		const stdout = process.stdout.write.bind(process.stdout)
		vi.spyOn(process.stdout, 'write').mockImplementation((chunk, ...rest) => {
			const text = String(chunk)
			const isJsonLine = text.startsWith('{')

			if (isJsonLine) {
				written.push(text)

				return true
			}

			return stdout(chunk as string, ...(rest as []))
		})

		const response = await fetch(`${url}/boom`, {
			headers: {
				[CORRELATION_ID_HEADER]: 'req-e2e-1',
			},
		})

		expect(logger).toBeDefined()
		expect(response.status).toBe(500)

		const lines = written
			.join('')
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>)

		expect(lines).toEqual([
			expect.objectContaining({
				context: 'Exceptions',
				error: expect.objectContaining({
					cause: {
						token: '[REDACTED]',
					},
					name: 'TypeError',
					stack: expect.stringContaining('TypeError'),
				}),
				level: 'error',
				message: 'Headers.append: "Bearer S3CR3T" is invalid',
				request_id: 'req-e2e-1',
				service: 'api',
			}),
		])
		expect(camelKeysOf(lines[0])).toEqual([])
	})

	it('answers an AppError without its plain fields and logs them on one warn line', async () => {
		const { url } = await start([
			ContextModule.register(),
			LoggerModule.register({
				adapter: 'cloudwatch',
				cloudwatch: {
					mode: 'stdout',
					service: 'api',
				},
			}),
		])
		const written: string[] = []
		const stdout = process.stdout.write.bind(process.stdout)
		vi.spyOn(process.stdout, 'write').mockImplementation((chunk, ...rest) => {
			const text = String(chunk)
			const isJsonLine = text.startsWith('{')

			if (isJsonLine) {
				written.push(text)

				return true
			}

			return stdout(chunk as string, ...(rest as []))
		})

		const response = await fetch(`${url}/boom/busy`, {
			headers: {
				[CORRELATION_ID_HEADER]: 'req-e2e-2',
			},
		})
		const text = await response.text()

		expect(response.status).toBe(409)
		expect(JSON.parse(text)).toEqual({
			code: 'lock.not_acquired',
			message: 'The resource is busy.',
			status_code: 409,
		})
		expect(text).not.toContain('order:ord-1')

		const lines = written
			.join('')
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>)

		expect(lines).toEqual([
			expect.objectContaining({
				code: 'lock.not_acquired',
				context: 'Exceptions',
				key: 'order:ord-1:payment',
				level: 'warn',
				lock_key: 'a1b2',
				message: 'The resource is busy.',
				// The class, not the inherited `Error` (@turystack/exceptions sets it).
				name: 'BusyError',
				request_id: 'req-e2e-2',
				status_code: 409,
			}),
		])
		expect(lines[0]).not.toHaveProperty('stack')
		expect(lines[0]).not.toHaveProperty('caller_fields')
		expect(camelKeysOf(lines[0])).toEqual([])
	})

	it('answers the email of iam.already_registered and logs it under metadata on the JSON line', async () => {
		const { url } = await start([
			ContextModule.register(),
			LoggerModule.register({
				adapter: 'cloudwatch',
				cloudwatch: {
					mode: 'stdout',
					service: 'api',
				},
			}),
		])
		const written: string[] = []
		const stdout = process.stdout.write.bind(process.stdout)
		vi.spyOn(process.stdout, 'write').mockImplementation((chunk, ...rest) => {
			const text = String(chunk)
			const isJsonLine = text.startsWith('{')

			if (isJsonLine) {
				written.push(text)

				return true
			}

			return stdout(chunk as string, ...(rest as []))
		})

		const response = await fetch(`${url}/boom/taken`, {
			headers: {
				[CORRELATION_ID_HEADER]: 'req-e2e-3',
			},
		})

		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({
			code: 'iam.already_registered',
			email: 'maria@example.com',
			message: 'Already registered',
			status_code: 409,
		})
		expect(written.join('')).toContain('"request_id":"req-e2e-3"')
		expect(written.join('')).not.toContain('"requestId"')
		expect(written.join('')).toContain('iam.already_registered')

		const exceptionLines = written
			.join('')
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter((line) => line.context === 'Exceptions')

		expect(exceptionLines).toEqual([
			expect.objectContaining({
				code: 'iam.already_registered',
				level: 'warn',
				metadata: {
					email: 'maria@example.com',
				},
				request_id: 'req-e2e-3',
			}),
		])
	})

	it('logs the metadata email in clear and masks its secret on the JSON line, at warn and at error', async () => {
		const { url } = await start([
			ContextModule.register(),
			LoggerModule.register({
				adapter: 'cloudwatch',
				cloudwatch: {
					mode: 'stdout',
					service: 'api',
				},
			}),
		])
		const written: string[] = []
		// Every chunk, JSON or not: a secret must not leak through either.
		const everything: string[] = []
		const stdout = process.stdout.write.bind(process.stdout)
		const keepAll = (chunk: unknown) => {
			everything.push(String(chunk))

			return true
		}
		vi.spyOn(process.stderr, 'write').mockImplementation(keepAll)
		vi.spyOn(process.stdout, 'write').mockImplementation((chunk, ...rest) => {
			const text = String(chunk)
			const isJsonLine = text.startsWith('{')

			everything.push(text)

			if (isJsonLine) {
				written.push(text)

				return true
			}

			return stdout(chunk as string, ...(rest as []))
		})

		const invite = await fetch(`${url}/boom/invite`, {
			headers: {
				[CORRELATION_ID_HEADER]: 'req-e2e-5',
			},
		})
		const send = await fetch(`${url}/boom/send`, {
			headers: {
				[CORRELATION_ID_HEADER]: 'req-e2e-6',
			},
		})

		expect(invite.status).toBe(409)
		expect(send.status).toBe(500)

		const exceptionLines = written
			.join('')
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter((line) => line.context === 'Exceptions')

		expect(exceptionLines).toEqual([
			expect.objectContaining({
				code: 'invite.expired',
				level: 'warn',
				metadata: {
					email: 'maria@example.com',
					invite_token: '[REDACTED]',
				},
				request_id: 'req-e2e-5',
			}),
			expect.objectContaining({
				code: 'email.send_failed',
				level: 'error',
				metadata: {
					email: 'ana@example.com',
					reset_token: '[REDACTED]',
				},
				request_id: 'req-e2e-6',
			}),
		])
		expect(everything.join('')).not.toContain('S3CR3T')
	})

	it('prints the metadata email in clear and masks its secret on the console logger, at warn and at error', async () => {
		const { url } = await start([])
		const written: string[] = []
		const keep = (chunk: unknown) => {
			written.push(String(chunk))

			return true
		}
		vi.spyOn(process.stdout, 'write').mockImplementation(keep)
		vi.spyOn(process.stderr, 'write').mockImplementation(keep)

		const invite = await fetch(`${url}/boom/invite`)
		const send = await fetch(`${url}/boom/send`)

		vi.restoreAllMocks()

		// Nest writes the level prefix, then the object: the email and its masked
		// secret sit in the object written right after the status's level.
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI colors
		const plain = written.map((chunk) => chunk.replace(/\u001b\[[0-9;]*m/g, ''))
		const lineOf = (code: string) => {
			const at = plain.findIndex((chunk) => chunk.includes(code))

			return `${plain[at - 1] ?? ''}${plain[at] ?? ''}`
		}

		expect(invite.status).toBe(409)
		expect(send.status).toBe(500)
		expect(
			plain.filter((chunk) => chunk.includes('invite.expired')),
		).toHaveLength(1)
		expect(
			plain.filter((chunk) => chunk.includes('email.send_failed')),
		).toHaveLength(1)
		expect(lineOf('invite.expired')).toMatch(
			/WARN[\s\S]*email: 'maria@example\.com',\s*invite_token: '\[REDACTED\]'/,
		)
		expect(lineOf('email.send_failed')).toMatch(
			/ERROR[\s\S]*email: 'ana@example\.com',\s*reset_token: '\[REDACTED\]'/,
		)
		expect(written.join('')).not.toContain('S3CR3T')
	})

	it('prints the metadata on the console logger when LoggerModule is not registered', async () => {
		const { logger, url } = await start([])
		const written: string[] = []
		const keep = (chunk: unknown) => {
			written.push(String(chunk))

			return true
		}
		vi.spyOn(process.stdout, 'write').mockImplementation(keep)
		vi.spyOn(process.stderr, 'write').mockImplementation(keep)

		const response = await fetch(`${url}/boom/taken`, {
			headers: {
				[CORRELATION_ID_HEADER]: 'req-e2e-4',
			},
		})

		vi.restoreAllMocks()

		expect(logger).toBeUndefined()
		expect(response.status).toBe(409)
		expect(written.join('')).toContain('iam.already_registered')
		expect(written.join('')).toContain('req-e2e-4')
		expect(written.join('')).toContain('maria@example.com')
	})

	it('leaves Nest on its own logger when LoggerModule is not registered', async () => {
		const { logger, url } = await start([])
		const error = vi
			.spyOn(ConsoleLogger.prototype, 'error')
			.mockImplementation(() => undefined)

		const response = await fetch(`${url}/boom`)

		expect(logger).toBeUndefined()
		expect(response.status).toBe(500)
		expect(error).toHaveBeenCalled()
	})
})
