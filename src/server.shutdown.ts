import type { Server as HttpServer } from 'node:http'

import type { NextFunction, Request, Response } from 'express'

/**
 * Milliseconds a drain waits for the requests in flight, when nothing else is
 * set. Below the 30 seconds ECS waits between SIGTERM and SIGKILL (the task's
 * `stopTimeout` default), so the pools still close before the kill.
 */
export const DEFAULT_SHUTDOWN_TIMEOUT_MILLISECONDS = 25_000

/** The signals a container runtime and a terminal stop the process with. */
export const SHUTDOWN_SIGNALS = [
	'SIGTERM',
	'SIGINT',
] as const satisfies readonly NodeJS.Signals[]

/** What a drain ended with: every request answered, or the timeout hit first. */
export type ServerDrainOutcome = {
	/** Requests still running when the timeout closed their connections. */
	abandonedRequests: number
	outcome: 'drained' | 'timed-out'
}

/**
 * The HTTP side of a graceful shutdown: a server that stops taking requests
 * and lets the ones it has finish.
 *
 * {@link requestTracker} counts the requests in flight and answers a request
 * that arrives while draining with `Connection: close`. {@link drain} marks
 * the server draining — `/health` then answers 503 — stops accepting
 * connections, and resolves when the last request is answered or the timeout
 * closes what is left.
 *
 * A request already running keeps its connection: Node closes it once its
 * response is out. Marking it `Connection: close` instead left a request
 * pipelined behind it unanswered, holding the drain until the timeout.
 *
 * Closing the database and Redis pools is not this class's job: it is the
 * application's `onModuleDestroy`/`onApplicationShutdown` hooks, which
 * `app.close()` runs after the drain, when no request can still need them.
 */
export class ServerShutdown {
	private inFlightRequests = 0
	private drainPromise?: Promise<ServerDrainOutcome>
	private idleWaiters: Array<() => void> = []

	constructor(
		private readonly httpServer: HttpServer,
		private readonly timeoutMilliseconds: number,
	) {}

	/** True from the moment a drain starts. */
	get draining(): boolean {
		return this.drainPromise !== undefined
	}

	/** Requests received and not yet answered. */
	get inFlight(): number {
		return this.inFlightRequests
	}

	/** The Express middleware that counts requests; registered before any route. */
	readonly requestTracker = (
		_request: Request,
		response: Response,
		next: NextFunction,
	): void => {
		this.inFlightRequests += 1

		if (this.draining) {
			response.setHeader('Connection', 'close')
		}

		// `close` fires once per response, answered or aborted by the client.
		response.once('close', () => {
			this.inFlightRequests -= 1

			if (this.inFlightRequests === 0) {
				for (const resolveIdle of this.idleWaiters.splice(0)) {
					resolveIdle()
				}
			}
		})

		next()
	}

	/** Starts the drain once; a second call answers the first one's outcome. */
	drain(): Promise<ServerDrainOutcome> {
		this.drainPromise ??= this.runDrain()

		return this.drainPromise
	}

	private async runDrain(): Promise<ServerDrainOutcome> {
		// Stops accepting connections and closes the idle keep-alive ones; the
		// callback is left out on purpose — `app.close()` closes the server
		// again and waits for it there.
		this.httpServer.close()
		this.httpServer.closeIdleConnections()

		let timer: NodeJS.Timeout | undefined
		const idle = new Promise<'drained'>((resolve) => {
			if (this.inFlightRequests === 0) {
				resolve('drained')

				return
			}

			this.idleWaiters.push(() => resolve('drained'))
		})
		const timeout = new Promise<'timed-out'>((resolve) => {
			timer = setTimeout(() => resolve('timed-out'), this.timeoutMilliseconds)
		})

		const outcome = await Promise.race([
			idle,
			timeout,
		])

		clearTimeout(timer)

		if (outcome === 'drained') {
			return {
				abandonedRequests: 0,
				outcome,
			}
		}

		const abandonedRequests = this.inFlightRequests

		this.httpServer.closeAllConnections()

		return {
			abandonedRequests,
			outcome,
		}
	}
}
