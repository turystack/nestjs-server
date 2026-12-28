import type {
	INestApplicationContext,
	LoggerService as NestLogger,
} from '@nestjs/common'
import { ModulesContainer } from '@nestjs/core'
import { LoggerService } from '@turystack/nestjs-logger'
import { describe, expect, it, vi } from 'vitest'

import { resolveAppLogger } from '@/app-logger.js'

/**
 * An app whose module graph holds `providers` (token → instance). Any other
 * `get` throws, as Nest's does for a provider it cannot find — the call
 * `resolveAppLogger` must never make.
 */
const appWith = (
	providers: [
		unknown,
		unknown,
	][],
) => {
	const modules = new Map([
		[
			'AppModule',
			{
				providers: new Map(
					providers.map(([token, instance]) => [
						token,
						{
							instance,
						},
					]),
				),
			},
		],
	])

	return {
		get: vi.fn((token: unknown) => {
			if (token === ModulesContainer) {
				return modules
			}

			throw new Error(`Nest could not find ${String(token)}`)
		}),
	} as unknown as INestApplicationContext & {
		get: ReturnType<typeof vi.fn>
	}
}

async function adapted() {
	const logger = new LoggerService()
	const calls: Record<string, unknown[][]> = {}

	for (const level of [
		'debug',
		'error',
		'fatal',
		'log',
		'verbose',
		'warn',
	] as const) {
		calls[level] = []
		vi.spyOn(logger, level).mockImplementation(
			(...loggedArguments: unknown[]) => {
				calls[level]?.push(loggedArguments)
			},
		)
	}

	const nest = (await resolveAppLogger(
		appWith([
			[
				LoggerService,
				logger,
			],
		]),
	)) as Required<NestLogger>

	return {
		calls,
		nest,
	}
}

describe('resolveAppLogger', () => {
	it('returns undefined when LoggerModule is not registered, without app.get on it', async () => {
		const app = appWith([])

		expect(await resolveAppLogger(app)).toBeUndefined()
		// `app.get` on a missing provider is what calls `process.exit(1)` in an
		// app made by `NestFactory.create`: only the container may be asked.
		expect(app.get.mock.calls).toEqual([
			[
				ModulesContainer,
			],
		])
	})

	it('returns undefined when the token holds something else', async () => {
		expect(
			await resolveAppLogger(
				appWith([
					[
						LoggerService,
						new Map(),
					],
				]),
			),
		).toBeUndefined()
	})

	it('logs an object given as the message as the payload', async () => {
		const { calls, nest } = await adapted()

		nest.log(
			{
				event: 'order_paid',
				orderId: 'o1',
			},
			'Orders',
		)
		nest.warn(
			{
				message: 'slow query',
				ms: 900,
			},
			'Db',
		)
		nest.log(
			new (class OrderPaid {
				orderId = 'o2'
			})(),
		)

		expect(calls.log).toEqual([
			[
				'Object',
				{
					context: 'Orders',
					event: 'order_paid',
					orderId: 'o1',
				},
			],
			[
				'OrderPaid',
				expect.objectContaining({
					orderId: 'o2',
				}),
			],
		])
		expect(calls.warn).toEqual([
			[
				'slow query',
				{
					context: 'Db',
					ms: 900,
				},
			],
		])
	})

	it("keeps a payload's own context under caller_fields", async () => {
		const { calls, nest } = await adapted()

		nest.log(
			{
				context: 'mine',
				event: 'e',
			},
			'Nest',
		)
		nest.log(
			'msg',
			{
				caller_fields: {
					earlier: 1,
				},
				context: 'mine',
			},
			'Nest',
		)
		nest.error(
			'failed',
			{
				stack: 'mine',
			},
			'Nest',
		)

		expect(calls.log).toEqual([
			[
				'Object',
				{
					caller_fields: {
						context: 'mine',
					},
					context: 'Nest',
					event: 'e',
				},
			],
			[
				'msg',
				{
					caller_fields: {
						context: 'mine',
						earlier: 1,
					},
					context: 'Nest',
				},
			],
		])
		expect(calls.error).toEqual([
			[
				'failed',
				{
					context: 'Nest',
					stack: 'mine',
				},
			],
		])
	})

	it('turns the trailing context Nest appends into a context field', async () => {
		const { calls, nest } = await adapted()

		nest.log('Mapped {/boom, GET} route', 'RouterExplorer')
		nest.log('plain')
		nest.debug(
			'cache',
			{
				key: 'k',
			},
			'Cache',
		)
		nest.warn('pair', 1, 2, 'Ctx')
		nest.verbose('v', 'Ctx')

		expect(calls.log).toEqual([
			[
				'Mapped {/boom, GET} route',
				{
					context: 'RouterExplorer',
				},
			],
			[
				'plain',
				undefined,
			],
		])
		expect(calls.debug).toEqual([
			[
				'cache',
				{
					context: 'Cache',
					key: 'k',
				},
			],
		])
		expect(calls.warn).toEqual([
			[
				'pair',
				{
					context: 'Ctx',
					value: [
						1,
						2,
					],
				},
			],
		])
		expect(calls.verbose).toEqual([
			[
				'v',
				{
					context: 'Ctx',
				},
			],
		])
	})

	it('reads error and fatal as (message, stack, context)', async () => {
		const { calls, nest } = await adapted()
		const failure = new Error('boom')

		nest.error(failure, undefined, 'Exceptions')
		nest.error('Nest internal msg', 'Error: stack\n at x', 'RoutesResolver')
		nest.fatal('down', 'Error: oom')

		expect(calls.error).toEqual([
			[
				failure,
				{
					context: 'Exceptions',
				},
			],
			[
				'Nest internal msg',
				{
					context: 'RoutesResolver',
					stack: 'Error: stack\n at x',
				},
			],
		])
		expect(calls.fatal).toEqual([
			[
				'down',
				{
					context: 'Error: oom',
				},
			],
		])
	})
})
