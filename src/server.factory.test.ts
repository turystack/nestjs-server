import { EventEmitter } from 'node:events'

import { Logger, VersioningType } from '@nestjs/common'
import { ModulesContainer, NestFactory } from '@nestjs/core'
import { SwaggerModule } from '@nestjs/swagger'
import { apiReference } from '@scalar/nestjs-api-reference'
import { ConfigService } from '@turystack/nestjs-config'
import { LoggerService } from '@turystack/nestjs-logger'
import { json } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Server } from '@/server.factory.js'

vi.mock('@nestjs/core', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@nestjs/core')>()
	return {
		...actual,
		NestFactory: {
			create: vi.fn(),
		},
	}
})

vi.mock('@nestjs/swagger', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@nestjs/swagger')>()
	return {
		...actual,
		SwaggerModule: {
			createDocument: vi.fn(() => ({
				components: {
					schemas: {
						AdminExtra: {
							type: 'object',
						},
					},
				},
				info: {},
				openapi: '3.0.0',
				paths: {
					'/api/v1/admin/users': {
						get: {
							operationId: 'listAdminUsers',
							responses: {},
						},
					},
					'/api/v1/billing': {
						get: {
							operationId: 'getBilling',
							responses: {},
						},
					},
				},
			})),
			setup: vi.fn(),
		},
	}
})

vi.mock('@scalar/nestjs-api-reference', () => ({
	apiReference: vi.fn(() => 'scalar-middleware'),
}))

vi.mock('express', () => ({
	json: vi.fn(() => 'json-middleware'),
}))

class AppModule {}

/**
 * The node servers the mocked apps hand out. Each one gets the signal
 * listeners `Server.create` installs; closing it in `afterEach` removes them.
 */
const httpServers: EventEmitter[] = []

function createAppMock() {
	const http = {
		get: vi.fn(),
		set: vi.fn(),
		use: vi.fn(),
	}
	const httpServer = Object.assign(new EventEmitter(), {
		close: vi.fn(),
		closeAllConnections: vi.fn(),
		closeIdleConnections: vi.fn(),
	})

	httpServers.push(httpServer)

	return {
		app: {
			enableCors: vi.fn(),
			enableVersioning: vi.fn(),
			flushLogs: vi.fn(),
			get: vi.fn((_token?: unknown, _options?: unknown): unknown => new Map()),
			getHttpAdapter: () => ({
				getInstance: () => http,
			}),
			getHttpServer: () => httpServer,
			listen: vi.fn(),
			setGlobalPrefix: vi.fn(),
			use: vi.fn(),
			useGlobalFilters: vi.fn(),
			useGlobalInterceptors: vi.fn(),
			useGlobalPipes: vi.fn(),
			useLogger: vi.fn(),
		},
		http,
	}
}

/** A module graph whose one module provides `logger` under its class. */
function withLogger(logger: LoggerService) {
	return new Map([
		[
			'LoggerModule',
			{
				controllers: new Map(),
				providers: new Map([
					[
						LoggerService,
						{
							instance: logger,
						},
					],
				]),
			},
		],
	])
}

function mockCreate(app: unknown) {
	vi.mocked(NestFactory.create).mockResolvedValue(
		app as Awaited<ReturnType<typeof NestFactory.create>>,
	)
}

describe('Server.create', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	afterEach(() => {
		for (const httpServer of httpServers.splice(0)) {
			httpServer.emit('close')
		}
	})

	it('should bootstrap with cors, prefix, versioning, transforms, and health route', async () => {
		const { app, http } = createAppMock()
		mockCreate(app)

		const result = await Server.create(AppModule, {
			description: 'Test API description',
			port: 3200,
			title: 'Test API',
		})

		expect(NestFactory.create).toHaveBeenCalledWith(AppModule, {
			bufferLogs: true,
		})
		expect(http.set).toHaveBeenCalledWith('trust proxy', 1)
		expect(app.enableCors).toHaveBeenCalled()
		expect(app.setGlobalPrefix).toHaveBeenCalledWith('api')
		expect(app.enableVersioning).toHaveBeenCalledWith({
			type: VersioningType.URI,
		})
		expect(app.useGlobalPipes).toHaveBeenCalledTimes(1)
		// built-in transforms: blacklist + fields
		expect(app.useGlobalInterceptors.mock.calls[0]).toHaveLength(2)
		expect(app.useGlobalFilters).toHaveBeenCalledTimes(1)
		expect(json).toHaveBeenCalled()
		expect(app.listen).toHaveBeenCalledWith(3200)
		expect(result).toBe(app)

		// health route responds with message + status
		const healthCall = http.get.mock.calls.find((call) => call[0] === '/health')
		expect(healthCall).toBeDefined()
		const send = vi.fn()
		const status = vi.fn(() => ({
			send,
		}))
		healthCall?.[1](
			{},
			{
				status,
			},
		)
		expect(status).toHaveBeenCalledWith(200)
		expect(send).toHaveBeenCalledWith({
			message: 'Test API is running',
			status: 'up',
		})

		// single openapi route when no projects
		const openapiCall = http.use.mock.calls.find(
			(call) => call[0] === '/api/openapi',
		)
		expect(openapiCall).toBeDefined()
		expect(apiReference).not.toHaveBeenCalled()
	})

	it('should flush the buffered bootstrap logs to Nest when no app logger is registered', async () => {
		const { app } = createAppMock()
		mockCreate(app)

		await Server.create(AppModule, {
			description: 'd',
			port: 1,
			title: 't',
		})

		expect(app.useLogger).not.toHaveBeenCalled()
		expect(app.flushLogs).toHaveBeenCalledTimes(1)
	})

	it('should hand Nest the LoggerService when nestjs-logger is registered, then flush', async () => {
		const { app } = createAppMock()
		const logger = new LoggerService()
		app.get.mockImplementation((token?: unknown) =>
			token === ModulesContainer ? withLogger(logger) : new Map(),
		)
		mockCreate(app)

		await Server.create(AppModule, {
			description: 'd',
			port: 1,
			title: 't',
		})

		expect(app.get).not.toHaveBeenCalledWith(LoggerService, expect.anything())
		expect(app.useLogger).toHaveBeenCalledTimes(1)
		// Flushed right after `useLogger`: a buffer left attached would keep a
		// failing boot's lines in memory (roadmap 08, round 3).
		expect(app.flushLogs).toHaveBeenCalledTimes(1)
		expect(app.flushLogs.mock.invocationCallOrder[0]).toBeGreaterThan(
			app.useLogger.mock.invocationCallOrder[0] as number,
		)
		expect(app.flushLogs.mock.invocationCallOrder[0]).toBeLessThan(
			app.listen.mock.invocationCallOrder[0] as number,
		)

		const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined)
		const failure = new Error('boom')
		app.useLogger.mock.calls[0]?.[0].error(failure, undefined, 'Exceptions')

		expect(error).toHaveBeenCalledWith(failure, {
			context: 'Exceptions',
		})
	})

	describe('the exception filter', () => {
		/** An `AppError` whose plain fields are an email and a secret. */
		class TakenError extends Error {
			readonly code = 'iam.already_registered'
			readonly email = 'maria@example.com'
			readonly resetToken = 'S3CR3T'
			readonly statusCode = 409
		}

		const host = (getHeader?: (name: string) => unknown) => {
			const response = {
				getHeader,
				headersSent: false,
				json: vi.fn(),
				status: vi.fn(),
			}
			response.status.mockReturnValue(response)

			return {
				switchToHttp: () => ({
					getResponse: () => response,
				}),
			} as never
		}

		const filterOf = (app: ReturnType<typeof createAppMock>['app']) =>
			app.useGlobalFilters.mock.calls[0]?.[0] as {
				catch(exception: unknown, host: never): void
			}

		it('should mask the console line with the default redact when no app logger is registered', async () => {
			const { app } = createAppMock()
			mockCreate(app)
			const warn = vi
				.spyOn(Logger.prototype, 'warn')
				.mockImplementation(() => undefined)

			await Server.create(AppModule, {
				description: 'd',
				port: 1,
				title: 't',
			})
			filterOf(app).catch(
				new TakenError('Already registered'),
				host(() => 'req-1'),
			)

			expect(warn.mock.calls[0]?.[0]).toMatchObject({
				code: 'iam.already_registered',
				email: 'maria@example.com',
				request_id: 'req-1',
				reset_token: '[REDACTED]',
			})
			expect(JSON.stringify(warn.mock.calls)).not.toContain('S3CR3T')
			warn.mockRestore()
		})

		it('should leave masking and the request_id to the app logger when it is registered', async () => {
			const { app } = createAppMock()
			app.get.mockImplementation((token?: unknown) =>
				token === ModulesContainer
					? withLogger(new LoggerService())
					: new Map(),
			)
			mockCreate(app)
			const warn = vi
				.spyOn(Logger.prototype, 'warn')
				.mockImplementation(() => undefined)

			await Server.create(AppModule, {
				description: 'd',
				port: 1,
				title: 't',
			})
			filterOf(app).catch(
				new TakenError('Already registered'),
				host(() => 'req-1'),
			)

			expect(warn.mock.calls[0]?.[0]).toMatchObject({
				code: 'iam.already_registered',
			})
			expect(warn.mock.calls[0]?.[0]).not.toHaveProperty('request_id')
			warn.mockRestore()
		})

		it('should log the metadata with its email in clear and its secret masked, at warn and at error', async () => {
			const { app } = createAppMock()
			mockCreate(app)
			const warn = vi
				.spyOn(Logger.prototype, 'warn')
				.mockImplementation(() => undefined)
			const error = vi
				.spyOn(Logger.prototype, 'error')
				.mockImplementation(() => undefined)

			/** An `AppError` whose `metadata` holds an email and a secret. */
			class WithMetadataError extends Error {
				constructor(
					readonly statusCode: number,
					readonly code: string,
					readonly metadata: Record<string, unknown>,
				) {
					super('failed')
				}
			}

			await Server.create(AppModule, {
				description: 'd',
				port: 1,
				title: 't',
			})
			filterOf(app).catch(
				new WithMetadataError(410, 'invite.expired', {
					email: 'maria@example.com',
					invite_token: 'S3CR3T',
				}),
				host(() => 'req-1'),
			)
			filterOf(app).catch(
				new WithMetadataError(500, 'email.send_failed', {
					email: 'ana@example.com',
					reset_token: 'S3CR3T',
				}),
				host(() => 'req-2'),
			)

			expect(warn.mock.calls[0]?.[0]).toMatchObject({
				code: 'invite.expired',
				metadata: {
					email: 'maria@example.com',
					invite_token: '[REDACTED]',
				},
				request_id: 'req-1',
			})
			expect(error.mock.calls[0]?.[0]).toMatchObject({
				code: 'email.send_failed',
				metadata: {
					email: 'ana@example.com',
					reset_token: '[REDACTED]',
				},
				request_id: 'req-2',
			})
			expect(
				JSON.stringify([
					warn.mock.calls,
					error.mock.calls,
				]),
			).not.toContain('S3CR3T')
			warn.mockRestore()
			error.mockRestore()
		})
	})

	it('should log a failed boot as fatal through the app logger, then rethrow', async () => {
		const { app } = createAppMock()
		const logger = new LoggerService()
		const fatal = vi.spyOn(logger, 'fatal').mockImplementation(() => undefined)
		const failure = new Error('init failed')
		app.get.mockImplementation((token?: unknown) =>
			token === ModulesContainer ? withLogger(logger) : new Map(),
		)
		app.listen.mockRejectedValue(failure)
		mockCreate(app)

		await expect(
			Server.create(AppModule, {
				description: 'd',
				port: 1,
				title: 't',
			}),
		).rejects.toBe(failure)

		expect(fatal).toHaveBeenCalledWith('Server failed to start', {
			context: 'Server',
			error: failure,
		})
	})

	it('should rethrow a failed boot untouched when no app logger is registered', async () => {
		const { app } = createAppMock()
		const failure = new Error('EADDRINUSE')
		app.listen.mockRejectedValue(failure)
		mockCreate(app)

		await expect(
			Server.create(AppModule, {
				description: 'd',
				port: 1,
				title: 't',
			}),
		).rejects.toBe(failure)
		expect(app.flushLogs).toHaveBeenCalledTimes(1)
	})

	it('should name the allowed origins and permit credentials when cors is given', async () => {
		const { app } = createAppMock()
		mockCreate(app)

		await Server.create(AppModule, {
			cors: {
				origins: [
					'http://localhost:3200',
				],
			},
			description: 'Test API description',
			port: 3200,
			title: 'Test API',
		})

		expect(app.enableCors).toHaveBeenCalledWith({
			credentials: true,
			exposedHeaders: [
				'Retry-After',
			],
			origin: [
				'http://localhost:3200',
			],
		})
	})

	it('should keep the permissive default when cors is not given', async () => {
		const { app } = createAppMock()
		mockCreate(app)

		await Server.create(AppModule, {
			description: 'Test API description',
			port: 3200,
			title: 'Test API',
		})

		expect(app.enableCors).toHaveBeenCalledWith({})
	})

	it('should resolve options from the typed config factory after bootstrap', async () => {
		const { app } = createAppMock()
		const config = new ConfigService({
			PORT: 4300,
		})
		app.get.mockImplementation((token?: unknown): unknown =>
			token === ModulesContainer
				? new Map([
						[
							'ConfigModule',
							{
								controllers: new Map(),
								providers: new Map([
									[
										ConfigService,
										{
											instance: config,
										},
									],
								]),
							},
						],
					])
				: new Map(),
		)
		mockCreate(app)

		const factory = vi.fn((resolvedConfig: ConfigService) => ({
			description: 'Factory configuration',
			port: resolvedConfig.get('PORT') as number,
			title: 'Factory API',
		}))

		await Server.create(AppModule, factory)

		// Read from the module graph: `app.get(ConfigService)` exits the process
		// when ConfigModule is missing (roadmap 08, round 4).
		expect(app.get).not.toHaveBeenCalledWith(ConfigService)
		expect(factory).toHaveBeenCalledWith(config)
		expect(app.listen).toHaveBeenCalledWith(4300)
	})

	it('should reject with the fix named when the config factory has no ConfigModule', async () => {
		const { app } = createAppMock()
		mockCreate(app)
		const factory = vi.fn()

		await expect(Server.create(AppModule, factory)).rejects.toThrow(
			'register ConfigModule.register({ schema })',
		)

		expect(app.get).not.toHaveBeenCalledWith(ConfigService)
		expect(factory).not.toHaveBeenCalled()
		expect(app.listen).not.toHaveBeenCalled()
	})

	it('should prepend custom interceptors before the built-in transforms', async () => {
		const { app } = createAppMock()
		mockCreate(app)

		const custom = {
			intercept: vi.fn(),
		}
		await Server.create(AppModule, {
			description: 'Test',
			interceptors: [
				custom,
			],
			port: 3200,
			title: 'Test',
		})

		const registered = app.useGlobalInterceptors.mock.calls[0]
		expect(registered).toHaveLength(3)
		expect(registered[0]).toBe(custom)
	})

	it('should register scalar docs for the single-project setup', async () => {
		const { app, http } = createAppMock()
		mockCreate(app)

		await Server.create(AppModule, {
			description: 'Test',
			docs: {
				customCss: '.custom { color: red; }',
				favicon: '/favicon.svg',
				provider: 'scalar',
				theme: 'saturn',
			},
			globalPrefix: 'v2',
			healthMessage: 'all good',
			port: 4000,
			title: 'Docs API',
		})

		const referenceCall = http.use.mock.calls.find(
			(call) => call[0] === '/v2/reference',
		)
		expect(referenceCall?.[1]).toBe('scalar-middleware')
		expect(apiReference).toHaveBeenCalledWith(
			expect.objectContaining({
				favicon: '/favicon.svg',
				pageTitle: 'Docs API',
				theme: 'saturn',
				url: '/v2-json',
			}),
		)
	})

	it('should split the document per project with its own openapi and reference', async () => {
		const { app, http } = createAppMock()
		mockCreate(app)

		await Server.create(AppModule, {
			description: 'Test',
			docs: {
				favicon: '/favicon.svg',
				provider: 'scalar',
				theme: 'default',
			},
			port: 3200,
			projects: [
				{
					name: 'main',
					title: 'Main API',
				},
				{
					name: 'admin',
					prefix: 'admin',
					theme: 'moon',
					title: 'Admin API',
				},
			],
			title: 'Test API',
		})

		// each project gets its own openapi json route
		const mainOpenapi = http.use.mock.calls.find(
			(call) => call[0] === '/api/v1/openapi',
		)
		const adminOpenapi = http.use.mock.calls.find(
			(call) => call[0] === '/api/v1/admin/openapi',
		)
		expect(mainOpenapi).toBeDefined()
		expect(adminOpenapi).toBeDefined()

		// each project document only contains its own paths
		const sendDoc = (call: unknown[] | undefined) => {
			const send = vi.fn()
			const handler = call?.[1] as (request: object, response: object) => void
			handler(
				{},
				{
					status: () => ({
						send,
					}),
				},
			)
			return send.mock.calls[0][0] as {
				info: {
					title?: string
				}
				paths: Record<string, unknown>
			}
		}
		const adminDoc = sendDoc(adminOpenapi)
		expect(Object.keys(adminDoc.paths)).toEqual([
			'/api/v1/admin/users',
		])
		const mainDoc = sendDoc(mainOpenapi)
		expect(Object.keys(mainDoc.paths)).toEqual([
			'/api/v1/billing',
		])

		// each project gets its own scalar reference with its theme/title
		expect(apiReference).toHaveBeenCalledWith(
			expect.objectContaining({
				pageTitle: 'Admin API',
				theme: 'moon',
				url: '/api/v1/admin/openapi',
			}),
		)
		expect(apiReference).toHaveBeenCalledWith(
			expect.objectContaining({
				pageTitle: 'Main API',
				theme: 'default',
				url: '/api/v1/openapi',
			}),
		)
	})

	it('lets a body that is not JSON go on with no body, and passes any other parser error on', async () => {
		const parser = vi.fn()
		vi.mocked(json).mockReturnValueOnce(parser as never)
		const { app } = createAppMock()
		mockCreate(app)

		await Server.create(AppModule, {
			description: 'Test',
			port: 3200,
			title: 'Test',
		})

		const wrappers = app.use.mock.calls
			.map(([middleware]) => middleware)
			.filter(
				(middleware): middleware is (...args: unknown[]) => void =>
					typeof middleware === 'function' &&
					middleware.toString().includes('parseJson'),
			)
		expect(wrappers).toHaveLength(1)
		const wrapper = wrappers[0] as (
			request: object,
			response: object,
			next: (error?: unknown) => void,
		) => void

		const malformed: {
			body?: unknown
		} = {
			body: 'raw',
		}
		const malformedNext = vi.fn()
		parser.mockImplementationOnce((_request, _response, done) =>
			done({
				type: 'entity.parse.failed',
			}),
		)
		wrapper(malformed, {}, malformedNext)
		expect(malformed.body).toBeUndefined()
		expect(malformedNext).toHaveBeenCalledTimes(1)
		expect(malformedNext).toHaveBeenCalledWith()

		const tooLarge = {
			type: 'entity.too.large',
		}
		const tooLargeNext = vi.fn()
		parser.mockImplementationOnce((_request, _response, done) => done(tooLarge))
		wrapper({}, {}, tooLargeNext)
		expect(tooLargeNext).toHaveBeenCalledWith(tooLarge)
	})

	it('should capture the raw body via the json verify hook', async () => {
		const { app } = createAppMock()
		mockCreate(app)

		await Server.create(AppModule, {
			description: 'Test',
			port: 3200,
			title: 'Test',
		})

		const jsonOptions = vi.mocked(json).mock.calls[0]?.[0] as {
			verify: (request: object, response: object, rawBody: Buffer) => void
		}
		const request: {
			rawBody?: Buffer
		} = {}
		const rawBody = Buffer.from('payload')
		jsonOptions.verify(request, {}, rawBody)
		expect(request.rawBody).toBe(rawBody)
	})

	it('should collect @ApiExtraModels schemas per project prefix', async () => {
		const { app, http } = createAppMock()
		mockCreate(app)

		class AdminController {}
		Reflect.defineMetadata(
			'swagger/apiExtraModels',
			[
				{
					name: 'AdminExtra',
				},
			],
			AdminController,
		)
		Reflect.defineMetadata('path', 'admin/users', AdminController)

		class WithoutModels {}
		class WithoutPath {}
		Reflect.defineMetadata(
			'swagger/apiExtraModels',
			[
				{
					name: 'Orphan',
				},
			],
			WithoutPath,
		)

		const modulesContainer = new Map([
			[
				'm1',
				{
					controllers: new Map([
						[
							'c1',
							{
								metatype: AdminController,
							},
						],
						[
							'c2',
							{
								metatype: undefined,
							},
						],
						[
							'c3',
							{
								metatype: WithoutModels,
							},
						],
						[
							'c4',
							{
								metatype: WithoutPath,
							},
						],
					]),
					// A Nest module always has one; the app logger is looked up here.
					providers: new Map(),
				},
			],
		])
		app.get.mockReturnValue(modulesContainer)

		await Server.create(AppModule, {
			description: 'Test',
			port: 3200,
			projects: [
				{
					name: 'admin',
					prefix: 'admin',
					title: 'Admin API',
				},
			],
			title: 'Test API',
		})

		// the admin doc keeps the extra model even without direct $refs
		const adminOpenapi = http.use.mock.calls.find(
			(call) => call[0] === '/api/v1/admin/openapi',
		)
		const send = vi.fn()
		const adminHandler = adminOpenapi?.[1] as (
			request: object,
			response: object,
		) => void
		adminHandler(
			{},
			{
				status: () => ({
					send,
				}),
			},
		)
		const doc = send.mock.calls[0][0] as {
			components?: {
				schemas?: Record<string, unknown>
			}
		}
		expect(doc.components?.schemas).toHaveProperty('AdminExtra')

		// no docs option → no scalar reference for projects either
		expect(apiReference).not.toHaveBeenCalled()
	})

	it('should suppress only duplicate-DTO logs while building the document', async () => {
		const { app } = createAppMock()
		mockCreate(app)

		const errorSpy = vi
			.spyOn(Logger, 'error')
			.mockImplementation(() => undefined)
		vi.mocked(SwaggerModule.createDocument).mockImplementationOnce(() => {
			Logger.error('Duplicate DTO detected: SomeDto')
			Logger.error('a real error')
			return {
				components: {},
				info: {},
				openapi: '3.0.0',
				paths: {},
			} as never
		})

		await Server.create(AppModule, {
			description: 'Test',
			port: 3200,
			title: 'Test',
		})

		expect(errorSpy).toHaveBeenCalledTimes(1)
		expect(errorSpy).toHaveBeenCalledWith('a real error')
		errorSpy.mockRestore()
	})
})
