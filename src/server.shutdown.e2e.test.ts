import 'reflect-metadata'

import { Agent, request as httpRequest } from 'node:http'
import net from 'node:net'

import type { INestApplication, OnApplicationShutdown } from '@nestjs/common'
import {
	ConsoleLogger,
	Controller,
	Get,
	Injectable,
	Logger,
	Module,
	type OnModuleDestroy,
} from '@nestjs/common'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Server } from '@/server.factory.js'
import { DEFAULT_SHUTDOWN_TIMEOUT_MILLISECONDS } from '@/server.shutdown.js'

/** What happened, in order: responses sent and lifecycle hooks run. */
const timeline: string[] = []

/** The slow requests waiting to be answered, released by the test. */
const pendingReleases: Array<() => void> = []

@Controller('slow')
class SlowController {
	@Get()
	async slow() {
		await new Promise<void>((resolve) => {
			pendingReleases.push(resolve)
		})
		timeline.push('response')

		return {
			answered: true,
		}
	}
}

/** Stands for the database pool and the Redis client a real app closes. */
@Injectable()
class PoolLifecycle implements OnModuleDestroy, OnApplicationShutdown {
	onModuleDestroy() {
		timeline.push('module-destroy')
	}

	onApplicationShutdown() {
		timeline.push('application-shutdown')
	}
}

@Module({
	controllers: [
		SlowController,
	],
	providers: [
		PoolLifecycle,
	],
})
class SlowModule {}

/**
 * A GET answered with its status and body. Without an agent it opens a fresh
 * connection and asks to close it; a keep-alive agent asks to keep it.
 */
function get(
	url: string,
	agent: Agent | false = false,
): Promise<{
	status: number
	body: string
}> {
	return new Promise((resolve, reject) => {
		const outgoing = httpRequest(
			url,
			{
				agent,
			},
			(response) => {
				let body = ''

				response.setEncoding('utf8')
				response.on('data', (chunk: string) => {
					body += chunk
				})
				response.on('end', () =>
					resolve({
						body,
						status: response.statusCode ?? 0,
					}),
				)
			},
		)

		outgoing.on('error', reject)
		outgoing.end()
	})
}

/** Resolves once `count` slow requests are waiting inside the controller. */
async function waitForPending(count: number): Promise<void> {
	const deadline = Date.now() + 5000

	while (pendingReleases.length < count) {
		if (Date.now() > deadline) {
			throw new Error(`only ${pendingReleases.length} of ${count} arrived`)
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}
}

/** Resolves once `condition` holds, polling the event loop. */
async function waitUntil(condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 5000

	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error('the condition never held')
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}
}

/** Resolves once `spy` was called. */
function waitForCall(spy: ReturnType<typeof vi.fn>): Promise<void> {
	return waitUntil(() => spy.mock.calls.length > 0)
}

/**
 * The shutdown through a real HTTP server: `Server.create` listening on a
 * port, requests over sockets, and the signal handler `Server.create`
 * installed called the way the process would call it. `process.exit` is
 * replaced, and the handler is called directly rather than through
 * `process.emit`, which would reach the test runner's own listeners too.
 */
describe('Server.create graceful shutdown (e2e, real HTTP server)', () => {
	let app: INestApplication | undefined
	let exit: ReturnType<typeof vi.fn>
	let signalListenersBefore: ReturnType<typeof process.listeners>

	beforeEach(() => {
		timeline.length = 0
		pendingReleases.length = 0
		signalListenersBefore = process.listeners('SIGTERM')
		exit = vi.fn()
		vi.spyOn(process, 'exit').mockImplementation(exit as never)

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
		for (const release of pendingReleases.splice(0)) {
			release()
		}

		await app?.close()
		app = undefined
		process.exitCode = undefined
		Logger.overrideLogger(new ConsoleLogger())
		vi.restoreAllMocks()
	})

	const boot = async (shutdownTimeoutMilliseconds?: number) => {
		app = await Server.create(SlowModule, {
			description: 'd',
			port: 0,
			shutdownTimeoutMilliseconds,
			title: 'Shutdown',
		})

		const url = (await app.getUrl()).replace('[::1]', '127.0.0.1')
		const handler = process
			.listeners('SIGTERM')
			.find((listener) => !signalListenersBefore.includes(listener)) as
			| ((signal: NodeJS.Signals) => void)
			| undefined

		if (!handler) {
			throw new Error('Server.create installed no SIGTERM listener')
		}

		return {
			signal: () => handler('SIGTERM'),
			url,
		}
	}

	it('defaults the drain below the 30 seconds ECS waits before SIGKILL', () => {
		expect(DEFAULT_SHUTDOWN_TIMEOUT_MILLISECONDS).toBeLessThan(30_000)
	})

	it('answers the requests in flight, refuses new ones, then closes the pools and exits', async () => {
		const { signal, url } = await boot()

		expect((await get(`${url}/health`)).status).toBe(200)

		const keepAlive = new Agent({
			keepAlive: true,
		})
		const inFlight = [
			get(`${url}/api/slow`, keepAlive),
			get(`${url}/api/slow`, keepAlive),
			get(`${url}/api/slow`, keepAlive),
		]

		await waitForPending(3)
		signal()

		// Stopped accepting: a new connection — a health check among them — is
		// refused while the three are still running.
		await expect(get(`${url}/health`)).rejects.toThrow(/ECONNREFUSED/)
		expect(timeline).toEqual([])
		expect(exit).not.toHaveBeenCalled()

		for (const release of pendingReleases.splice(0)) {
			release()
		}

		const answered = await Promise.all(inFlight)

		expect(answered.map((response) => response.status)).toEqual([
			200,
			200,
			200,
		])
		// Kept alive by the client, each connection is closed by the server
		// once its response is out, so none can hold the drain open.
		await waitUntil(
			() =>
				Object.values(keepAlive.freeSockets).flat().length === 0 &&
				Object.values(keepAlive.sockets).flat().length === 0,
		)
		keepAlive.destroy()
		expect(answered.map((response) => JSON.parse(response.body))).toEqual([
			{
				answered: true,
			},
			{
				answered: true,
			},
			{
				answered: true,
			},
		])

		await waitForCall(exit)

		// The pools close after the last response, never under it.
		expect(timeline).toEqual([
			'response',
			'response',
			'response',
			'module-destroy',
			'application-shutdown',
		])
		expect(process.exitCode).toBeUndefined()
		app = undefined
	})

	it('answers a health check that reaches it while draining with 503 and Connection: close', async () => {
		const { signal, url } = await boot()
		const { port } = new URL(url)

		// A slow request keeps the drain open; the health check's headers are
		// still arriving when the signal lands, and end after it.
		const slow = get(`${url}/api/slow`)
		const socket = net.connect(Number(port), '127.0.0.1')
		let received = ''

		socket.setEncoding('utf8')
		socket.on('data', (chunk: string) => {
			received += chunk
		})
		const closed = new Promise<void>((resolve) => socket.on('close', resolve))

		await new Promise<void>((resolve) => socket.on('connect', resolve))
		socket.write('GET /health HTTP/1.1\r\nHost: localhost\r\n')
		await waitForPending(1)
		signal()
		socket.write('\r\n')
		await closed

		expect(received).toMatch(/^HTTP\/1\.1 503/)
		expect(received).toMatch(/connection: close/i)
		expect(received).toContain('"status":"draining"')

		for (const release of pendingReleases.splice(0)) {
			release()
		}

		expect((await slow).status).toBe(200)
		await waitForCall(exit)
		app = undefined
	})

	it('answers a request pipelined behind one in flight, and does not wait for the timeout', async () => {
		// A connection that asked to be closed while a pipelined request waited
		// behind it held the drain until the timeout: the in-flight responses
		// keep the connection, and the server closes it once it is idle.
		const { signal, url } = await boot(3000)
		const { port } = new URL(url)
		const socket = net.connect(Number(port), '127.0.0.1')
		let received = ''

		socket.setEncoding('utf8')
		socket.on('data', (chunk: string) => {
			received += chunk
		})
		const closed = new Promise<void>((resolve) => socket.on('close', resolve))

		await new Promise<void>((resolve) => socket.on('connect', resolve))
		socket.write('GET /api/slow HTTP/1.1\r\nHost: localhost\r\n\r\n')
		await waitForPending(1)

		const started = Date.now()

		signal()
		socket.write('GET /health HTTP/1.1\r\nHost: localhost\r\n\r\n')
		await new Promise((resolve) => setTimeout(resolve, 50))

		for (const release of pendingReleases.splice(0)) {
			release()
		}

		await closed
		await waitForCall(exit)

		const responses = received.split(/(?=HTTP\/1\.1 )/)

		expect(responses).toHaveLength(2)
		expect(responses[0]).toMatch(/^HTTP\/1\.1 200/)
		expect(responses[1]).toMatch(/^HTTP\/1\.1 503/)
		expect(Date.now() - started).toBeLessThan(1000)
		expect(process.exitCode).toBeUndefined()
		app = undefined
	})

	it('closes what is left when the timeout hits first, and exits with 1', async () => {
		const { signal, url } = await boot(200)
		const stuck = get(`${url}/api/slow`)

		await waitForPending(1)

		const started = Date.now()

		signal()

		await expect(stuck).rejects.toThrow(/socket hang up|ECONNRESET/)
		await waitForCall(exit)

		expect(Date.now() - started).toBeLessThan(2000)
		expect(timeline).toEqual([
			'module-destroy',
			'application-shutdown',
		])
		expect(process.exitCode).toBe(1)
		app = undefined
	})

	it('handles one signal: the listeners are gone once it arrives', async () => {
		const { signal } = await boot()

		expect(process.listenerCount('SIGTERM')).toBe(
			signalListenersBefore.length + 1,
		)
		expect(process.listenerCount('SIGINT')).toBeGreaterThan(0)

		signal()

		expect(process.listenerCount('SIGTERM')).toBe(signalListenersBefore.length)

		await waitForCall(exit)
		app = undefined
	})

	it('removes the signal listeners when the app is closed another way', async () => {
		const sigintBefore = process.listenerCount('SIGINT')

		await boot()
		await app?.close()
		app = undefined

		expect(process.listenerCount('SIGTERM')).toBe(signalListenersBefore.length)
		expect(process.listenerCount('SIGINT')).toBe(sigintBefore)
		expect(exit).not.toHaveBeenCalled()
	})
})
