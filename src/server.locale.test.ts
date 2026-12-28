import { EventEmitter } from 'node:events'

import { NestFactory } from '@nestjs/core'
import { type OpenAPIObject, SwaggerModule } from '@nestjs/swagger'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createCorrelationMiddleware } from '@/correlation.middleware.js'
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

vi.mock('@/correlation.middleware.js', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@/correlation.middleware.js')>()

	return {
		...actual,
		createCorrelationMiddleware: vi.fn(async () => undefined),
	}
})

vi.mock('@nestjs/swagger', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@nestjs/swagger')>()

	return {
		...actual,
		SwaggerModule: {
			createDocument: vi.fn(() => ({
				info: {},
				openapi: '3.0.0',
				paths: {},
			})),
			setup: vi.fn(),
		},
	}
})

vi.mock('express', () => ({
	json: vi.fn(() => 'json-middleware'),
}))

const servers: EventEmitter[] = []

function bootApp() {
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

	servers.push(httpServer)
	vi.mocked(NestFactory.create).mockResolvedValue({
		enableCors: vi.fn(),
		enableVersioning: vi.fn(),
		flushLogs: vi.fn(),
		get: vi.fn(() => new Map()),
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
	} as never)
}

class AppModule {}

describe('Server.create — locales', () => {
	afterEach(() => {
		for (const server of servers.splice(0)) {
			server.emit('close')
		}

		vi.clearAllMocks()
	})

	it('hands the configured locales to the request-context middleware', async () => {
		bootApp()

		await Server.create(AppModule, {
			description: 'API',
			locales: [
				'pt-br',
				'en',
			],
			port: 3201,
			title: 'API',
		})

		expect(createCorrelationMiddleware).toHaveBeenCalledWith(undefined, {
			locales: [
				'pt-br',
				'en',
			],
		})
	})

	it('states x-locale and request.locale_unsupported in the published document', async () => {
		bootApp()
		vi.mocked(SwaggerModule.createDocument).mockReturnValueOnce({
			info: {
				title: 'API',
				version: '1',
			},
			openapi: '3.0.0',
			paths: {
				'/api/v1/console/pets': {
					get: {
						responses: {
							200: {
								description: 'List pets',
							},
						},
					},
				},
			},
		})

		await Server.create(AppModule, {
			description: 'API',
			locales: [
				'pt-br',
				'en',
			],
			port: 3203,
			title: 'API',
		})

		const published = vi.mocked(SwaggerModule.setup).mock.calls[0]?.[2] as
			| OpenAPIObject
			| undefined
		const operation = published?.paths['/api/v1/console/pets']?.get

		expect(operation?.parameters).toEqual([
			expect.objectContaining({
				in: 'header',
				name: 'x-locale',
				required: false,
				schema: {
					enum: [
						'pt-br',
						'en',
					],
					type: 'string',
				},
			}),
		])
		expect(JSON.stringify(operation?.responses?.[400])).toContain(
			'request.locale_unsupported',
		)
	})

	it('reads no locale when none is configured', async () => {
		bootApp()

		await Server.create(AppModule, {
			description: 'API',
			port: 3202,
			title: 'API',
		})

		expect(createCorrelationMiddleware).toHaveBeenCalledWith(undefined, {})
	})
})
