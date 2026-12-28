import 'reflect-metadata'

import net from 'node:net'

import type { INestApplication } from '@nestjs/common'
import {
	Body,
	ConsoleLogger,
	Controller,
	Get,
	HttpException,
	Injectable,
	Logger,
	Module,
	Post,
} from '@nestjs/common'
import { ConfigModule, type ConfigService } from '@turystack/nestjs-config'
import { LoggerModule } from '@turystack/nestjs-logger'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { Server } from '@/server.factory.js'

import { Controller as RouteController } from '@/decorators/controller.decorator.js'
import { Route } from '@/decorators/route.decorator.js'

const cloudwatch = () =>
	LoggerModule.register({
		adapter: 'cloudwatch',
		cloudwatch: {
			mode: 'stdout',
			service: 'api',
		},
	})

@Module({})
class BareModule {}

@Module({
	imports: [
		cloudwatch(),
	],
})
class LoggedModule {}

@Controller('wire')
class WireController {
	@Post('echo')
	echo(@Body() body: unknown) {
		return body
	}

	@Get('custom')
	custom() {
		throw new HttpException(
			{
				errorCode: 'X',
				retryAfter: 3,
			},
			409,
		)
	}
}

const checkedBody = z.object({
	x: z.string(),
})

@RouteController({
	path: 'checked',
	tag: 'Checked',
})
class CheckedController {
	@Route({
		description: 'Echoes a body that has a schema.',
		method: 'POST',
		parameters: {
			body: checkedBody,
		},
		path: '',
		responses: {
			201: checkedBody,
		},
		summary: 'Checked echo',
	})
	checked(@Body() body: z.infer<typeof checkedBody>) {
		return body
	}
}

@Module({
	controllers: [
		WireController,
		CheckedController,
	],
})
class WireModule {}

@Module({
	imports: [
		ConfigModule.register({
			envFilePath: false,
			schema: {
				BOOT_TITLE: z.string().default('Configured'),
			},
		}),
	],
})
class ConfiguredModule {}

@Injectable()
class FailingInit {
	onModuleInit() {
		throw new Error('init failed')
	}
}

@Module({
	imports: [
		cloudwatch(),
	],
	providers: [
		FailingInit,
	],
})
class FailingModule {}

/**
 * Boots through the real `NestFactory.create` — not `Test.createTestingModule`
 * — because that is where the app is wrapped in the proxy whose failed `get`
 * calls `process.exit(1)` (roadmap 08, round 3), and where `bufferLogs` holds
 * the bootstrap lines until they are flushed.
 */
describe('Server.create (e2e, real NestFactory)', () => {
	let app: INestApplication | undefined
	let lines: Record<string, unknown>[]
	let exit: ReturnType<typeof vi.spyOn>

	beforeEach(() => {
		lines = []
		exit = vi
			.spyOn(process, 'exit')
			.mockImplementation((() => undefined) as never)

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
		// Nest's console logger, when it is the one in place, stays quiet.
		for (const level of [
			'log',
			'warn',
			'error',
		] as const) {
			vi.spyOn(ConsoleLogger.prototype, level).mockImplementation(
				() => undefined,
			)
		}
	})

	afterEach(async () => {
		await app?.close()
		app = undefined
		Logger.overrideLogger(new ConsoleLogger())
		vi.restoreAllMocks()
	})

	const options = (port = 0) => ({
		description: 'd',
		port,
		title: 'Boot',
	})

	it('boots without LoggerModule, on Nest’s logger, and never exits', async () => {
		app = await Server.create(BareModule, options())

		const response = await fetch(`${await app.getUrl()}/health`)

		expect(exit).not.toHaveBeenCalled()
		expect(response.status).toBe(200)
		expect(lines).toEqual([])
	})

	it('boots with LoggerModule and writes the bootstrap lines as JSON', async () => {
		app = await Server.create(LoggedModule, options())

		expect(exit).not.toHaveBeenCalled()
		expect(lines).toContainEqual(
			expect.objectContaining({
				context: 'NestApplication',
				level: 'info',
				message: 'Nest application successfully started',
				service: 'api',
			}),
		)
	})

	it('writes a throwing onModuleInit as a fatal JSON line, then rejects', async () => {
		await expect(Server.create(FailingModule, options())).rejects.toThrow(
			'init failed',
		)

		expect(lines).toContainEqual(
			expect.objectContaining({
				context: 'Server',
				error: expect.objectContaining({
					message: 'init failed',
					name: 'Error',
				}),
				level: 'fatal',
				message: 'Server failed to start',
			}),
		)
	})

	it('resolves the (config) => options form from ConfigModule', async () => {
		const factory = vi.fn((config: ConfigService) => ({
			...options(),
			title: String(config.get('BOOT_TITLE' as never)),
		}))

		app = await Server.create(ConfiguredModule, factory)

		const response = await fetch(`${await app.getUrl()}/health`)

		expect(exit).not.toHaveBeenCalled()
		expect(await response.json()).toEqual({
			message: 'Configured is running',
			status: 'up',
		})
	})

	it('rejects the (config) => options form without ConfigModule, and never exits', async () => {
		const factory = vi.fn(() => options())

		await expect(Server.create(LoggedModule, factory)).rejects.toThrow(
			'register ConfigModule.register({ schema })',
		)

		expect(exit).not.toHaveBeenCalled()
		expect(factory).not.toHaveBeenCalled()
		expect(lines).toContainEqual(
			expect.objectContaining({
				context: 'Server',
				error: expect.objectContaining({
					message: expect.stringContaining('ConfigModule'),
				}),
				level: 'fatal',
				message: 'Server failed to start',
			}),
		)
	})

	it('writes a port in use as JSON lines, then rejects', async () => {
		const blocker = net.createServer().listen(0)
		await new Promise((resolve) => blocker.once('listening', resolve))
		const { port } = blocker.address() as net.AddressInfo

		try {
			await expect(
				Server.create(LoggedModule, options(port)),
			).rejects.toMatchObject({
				code: 'EADDRINUSE',
			})
		} finally {
			blocker.close()
		}

		expect(lines).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					context: 'NestApplication',
					level: 'error',
					message: expect.stringContaining('EADDRINUSE'),
				}),
				expect.objectContaining({
					context: 'Server',
					level: 'fatal',
					message: 'Server failed to start',
				}),
			]),
		)
	})

	describe('error bodies on the wire', () => {
		const post = (url: string, body: string) =>
			fetch(url, {
				body,
				headers: {
					'content-type': 'application/json',
				},
				method: 'POST',
			})

		it('answers a body over the parser limit with 413, never 500', async () => {
			const errors = vi.spyOn(Logger.prototype, 'error')
			app = await Server.create(WireModule, options())
			const url = `${await app.getUrl()}/api/wire/echo`

			const small = await post(
				url,
				JSON.stringify({
					x: 'a',
				}),
			)
			const big = await post(
				url,
				JSON.stringify({
					x: 'a'.repeat(300_000),
				}),
			)

			expect(small.status).toBe(201)
			expect(big.status).toBe(413)
			expect(await big.json()).toEqual({
				code: 'PAYLOAD_TOO_LARGE',
				message: 'request entity too large',
				status_code: 413,
			})
			expect(errors).not.toHaveBeenCalled()
		})

		it('sends no `error` key on an unknown route or malformed JSON', async () => {
			app = await Server.create(WireModule, options())
			const base = await app.getUrl()

			const missing = await fetch(`${base}/api/nowhere`)
			// A body that is not JSON goes on with no body: the route's body
			// schema is what answers the 400.
			const malformed = await post(`${base}/api/v1/checked`, '{bad')
			const unchecked = await post(`${base}/api/wire/echo`, '{bad')

			expect(missing.status).toBe(404)
			expect(await missing.json()).toEqual({
				code: 'NOT_FOUND',
				message: 'Cannot GET /api/nowhere',
				status_code: 404,
			})
			expect(unchecked.status).toBe(201)
			expect(await unchecked.text()).toBe('')
			expect(malformed.status).toBe(400)
			const body = (await malformed.json()) as Record<string, unknown>
			expect(body).toMatchObject({
				code: 'validation.invalid_payload',
				status_code: 400,
			})
			// The schema's 400 lists the issues under `errors`; never `error`.
			expect(body).not.toHaveProperty('error')
			// The parser's own message quotes what was sent: none of it leaves.
			expect(JSON.stringify(body)).not.toContain('bad')
			expect(Object.keys(body).sort()).toEqual([
				'code',
				'errors',
				'message',
				'status_code',
			])
		})

		it('writes the camelCase keys of an HttpException body as snake_case', async () => {
			app = await Server.create(WireModule, options())

			const response = await fetch(`${await app.getUrl()}/api/wire/custom`)

			expect(response.status).toBe(409)
			expect(await response.json()).toEqual({
				code: 'CONFLICT',
				error_code: 'X',
				retry_after: 3,
				status_code: 409,
			})
		})
	})
})
