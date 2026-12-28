import { Logger } from '@nestjs/common'
import type { RequestContext } from '@turystack/nestjs-context'
import type { NextFunction, Request, Response } from 'express'

import { CORRELATION_ID_HEADER } from '@/correlation.middleware.js'

/** The message of every access line: one per request, stable, searchable. */
export const ACCESS_LOG_MESSAGE = 'http access'

/** Nest's context of the access line, written to it as `context`. */
export const ACCESS_LOG_CONTEXT = 'Http'

/**
 * The `route` of a request no route answered: an unknown path (Nest's 404), or
 * a body the parser refused before routing. The raw path is never written, nor
 * the parameters a route took from it: a secret rides in a path under any name
 * (`/invites/:code`, `/reset/:reset_key`, a `{*path}` wildcard), and the
 * redact masks a secret only by a key it knows.
 */
export const UNMATCHED_ROUTE = '(unmatched)'

/**
 * The `status_code` of a request whose client went away before the response
 * was written: nginx's "client closed request". Nothing reached the client,
 * so the status the handler had set says nothing.
 */
export const CLIENT_CLOSED_REQUEST = 499

/** The readiness probe: polled every few seconds, never logged. */
export const ACCESS_LOG_SKIPPED_PATHS: ReadonlySet<string> = new Set([
	'/health',
])

/** Masks a log line — `createRedactor()` of `@turystack/nestjs-logger`. */
type LogRedactor = (value: unknown) => unknown

/** The level of an access line: Nest's `log` is the logger's `info`. */
export type AccessLogLevel = 'error' | 'log' | 'warn'

/**
 * One access line. Never a body, the raw URL, its path parameters or the query
 * string; of the headers, only the `user-agent`. A query's keys are the app's
 * own: a token or an OAuth `code` rides under any name, and the redact masks
 * only the keys it knows.
 */
export type AccessLogLine = {
	/** Set only when the client closed the connection before the response. */
	aborted?: true
	/** The error code the body carried (`validation.invalid_payload`). */
	code?: string
	duration_milliseconds: number
	/**
	 * The client's IP as Express resolves it (`request.ip`): with the
	 * `trust proxy` of `Server.create` (one hop), the last `x-forwarded-for`
	 * entry — the address the one proxy in front saw, not a hop the client
	 * wrote before it. With no proxy in front, the client writes it. Read when the
	 * request arrives; absent when the socket has no address.
	 */
	ip_address?: string
	method: string
	/** The route template (`/api/v1/console/members/:member_id`). */
	route: string
	status_code: number
	/**
	 * The `user-agent` header as sent, cut at {@link USER_AGENT_MAX_LENGTH};
	 * absent when none was sent.
	 */
	user_agent?: string
}

export type AccessLogOptions = {
	/**
	 * `true` when Nest's lines go through the `LoggerService` of
	 * `@turystack/nestjs-logger`: its context bridge adds `request_id`,
	 * `actor_id` and `organization_id`. Otherwise the middleware writes them
	 * itself, from the request context.
	 */
	appLogger?: boolean
	/**
	 * Paths the server answers outside Nest's router — the OpenAPI document,
	 * the reference UI — logged by their own fixed path instead of
	 * {@link UNMATCHED_ROUTE}. Read when the response finishes, so a set the
	 * factory fills after creating the middleware is seen whole.
	 */
	fixedPaths?: ReadonlySet<string>
	/** Masks the line Nest's console logger prints, when no app logger does. */
	redact?: LogRedactor
}

type Middleware = (
	request: Request,
	response: Response,
	next: NextFunction,
) => void

type ContextPackage = Pick<
	typeof import('@turystack/nestjs-context'),
	'getCurrentContext' | 'runWithContext'
>

/**
 * The error code each answered error carried, so the access line names it
 * without reading the body. Weak: it lives as long as the response does.
 */
const responseCodes = new WeakMap<Response, string>()

/**
 * Records the `code` of the error body a response is about to send.
 * `AppErrorTransform` calls it for every error it answers.
 */
export function recordResponseCode(response: Response, code: string): void {
	responseCodes.set(response, code)
}

/**
 * The longest `user_agent` written: a real one is a few hundred characters,
 * and a client can send kilobytes into every line.
 */
export const USER_AGENT_MAX_LENGTH = 512

/**
 * The client's IP: `request.ip`, as Express resolves it with the
 * `trust proxy` of `Server.create` (one hop) — the last `x-forwarded-for`
 * entry, or the socket's address when there is no such header. Never the
 * first entry, which the client writes. `undefined` when the socket has no
 * address. The one source of the IP: the access log and `@Request()` both
 * read it here, so they always agree.
 */
export function clientIpOf(request: Pick<Request, 'ip'>): string | undefined {
	return request.ip || undefined
}

/**
 * The client of a request: its IP ({@link clientIpOf}) and its `user-agent`
 * header, each left out when the request has none. A repeated `user-agent`
 * header counts as its first value.
 */
export function clientFieldsOf(
	request: Request,
): Pick<AccessLogLine, 'ip_address' | 'user_agent'> {
	const ipAddress = clientIpOf(request)
	const header = request.headers['user-agent'] as string | string[] | undefined
	const userAgent = Array.isArray(header) ? header[0] : header

	return {
		...(ipAddress && {
			ip_address: ipAddress,
		}),
		...(userAgent && {
			user_agent: userAgent.slice(0, USER_AGENT_MAX_LENGTH),
		}),
	}
}

/** `info` (Nest's `log`) for 2xx and 3xx, `warn` for 4xx, `error` for 5xx. */
export function accessLogLevel(statusCode: number): AccessLogLevel {
	if (statusCode >= 500) {
		return 'error'
	}

	return statusCode >= 400 ? 'warn' : 'log'
}

/**
 * The requests no route answered: Nest's not-found handler ran for them.
 * Weak: it lives as long as the request does.
 */
const unmatchedRequests = new WeakSet<Request>()

/**
 * Wraps Nest's not-found handler so the access line knows the request matched
 * no route. `request.route` alone cannot say it: a middleware applied with
 * `forRoutes('{*path}')` is an Express route too, and its path stays on the
 * request when nothing after it answers.
 */
export function markingUnmatched<
	THandler extends (...parameters: never[]) => unknown,
>(handler: THandler): THandler {
	return ((...parameters: Parameters<THandler>) => {
		const [request] = parameters as unknown as [
			Request | undefined,
		]

		if (request) {
			unmatchedRequests.add(request)
		}

		return handler(...parameters)
	}) as THandler
}

/**
 * The route the request matched, as it was declared — never the URL it came
 * with. Express sets `request.route` on the route that answered and leaves it
 * there. A request Nest's not-found handler answered ({@link markingUnmatched}),
 * or that never reached a route — a body the parser refused — gets
 * {@link UNMATCHED_ROUTE}; a path the server mounted itself, that path.
 */
export function routeTemplateOf(
	request: Request,
	fixedPaths: ReadonlySet<string> = new Set(),
): string {
	const isUnmatched = unmatchedRequests.has(request)

	if (isUnmatched) {
		return UNMATCHED_ROUTE
	}

	// The path it arrived with: a handler mounted with `use(path, …)` sees
	// `request.path` relative to its mount, and leaves it so once it answers.
	const arrivedPath = (request.originalUrl ?? request.url).split('?')[0] ?? ''
	const isFixedPath = fixedPaths.has(arrivedPath)

	if (isFixedPath) {
		return arrivedPath
	}

	const route = (
		request as Request & {
			route?: {
				path?: unknown
			}
		}
	).route
	const path = route?.path

	return typeof path === 'string' ? path : UNMATCHED_ROUTE
}

async function loadContextPackage(): Promise<ContextPackage | undefined> {
	try {
		const { getCurrentContext, runWithContext } = await import(
			'@turystack/nestjs-context'
		)

		return {
			getCurrentContext,
			runWithContext,
		}
	} catch {
		return undefined
	}
}

/**
 * The request context's fields, for the console line: with the app logger
 * the context bridge writes them, and a payload's own would be moved aside.
 */
function contextFieldsOf(
	scope: RequestContext | undefined,
	response: Response,
): Record<string, string> {
	const echoed = response.getHeader(CORRELATION_ID_HEADER)
	const requestId =
		scope?.correlationId ?? (typeof echoed === 'string' ? echoed : undefined)
	const organizationId = scope?.actor?.organizationId ?? scope?.tenantId

	return {
		...(requestId && {
			request_id: requestId,
		}),
		...(organizationId && {
			organization_id: organizationId,
		}),
		...(scope?.actor && {
			actor_id: scope.actor.id,
		}),
	}
}

/**
 * The access log: one line per request, written when the response finishes —
 * or when the client closes the connection first, then with `status_code`
 * {@link CLIENT_CLOSED_REQUEST} and `aborted: true`.
 *
 * The line is a summary: `method`, the route template, `status_code`,
 * `duration_milliseconds`, the client's `ip_address` and `user_agent`
 * ({@link clientFieldsOf}) and, for an error, the `code` its body carried.
 * The request's `request_id`, `actor_id` and `organization_id` come from the
 * request context — the actor is the one authentication attached, read when
 * the line is written. No body, other header, raw path or query string is ever
 * read into it. {@link ACCESS_LOG_SKIPPED_PATHS} are not logged.
 *
 * Registered right after the correlation middleware, so it runs inside the
 * request's scope and before the body parser: a refused body has its line too.
 * Instrumentation never changes behavior: a line that fails to be written
 * leaves the response untouched.
 */
export async function createAccessLogMiddleware(
	options: AccessLogOptions = {},
): Promise<Middleware> {
	const contextPackage = await loadContextPackage()
	const logger = new Logger(ACCESS_LOG_CONTEXT)

	const write = (
		request: Request,
		response: Response,
		startedAt: number,
		scope: RequestContext | undefined,
		aborted: boolean,
		client: Pick<AccessLogLine, 'ip_address' | 'user_agent'>,
	) => {
		const statusCode = aborted ? CLIENT_CLOSED_REQUEST : response.statusCode
		const code = responseCodes.get(response)
		const line: AccessLogLine = {
			...(aborted && {
				aborted: true,
			}),
			...(code !== undefined && {
				code,
			}),
			duration_milliseconds: Math.round(performance.now() - startedAt),
			...client,
			method: request.method,
			route: routeTemplateOf(request, options.fixedPaths),
			status_code: statusCode,
		}
		const level = accessLogLevel(statusCode)

		if (options.appLogger) {
			logger[level](ACCESS_LOG_MESSAGE, line)
			return
		}

		const consoleLine = {
			...line,
			...contextFieldsOf(scope, response),
		}

		logger[level](
			ACCESS_LOG_MESSAGE,
			options.redact ? options.redact(consoleLine) : consoleLine,
		)
	}

	return (request, response, next) => {
		const isSkipped = ACCESS_LOG_SKIPPED_PATHS.has(request.path)

		if (isSkipped) {
			next()
			return
		}

		const startedAt = performance.now()
		// Held, not re-read: `finish` and `close` may fire outside the scope,
		// and authentication mutates this same object when it knows the actor.
		const scope = contextPackage?.getCurrentContext()
		// Read on arrival: once the client is gone, its socket has no address.
		const client = clientFieldsOf(request)
		let written = false

		const onDone = (aborted: boolean) => {
			if (written) {
				return
			}

			written = true

			try {
				if (scope && contextPackage) {
					contextPackage.runWithContext(scope, () =>
						write(request, response, startedAt, scope, aborted, client),
					)
				} else {
					write(request, response, startedAt, scope, aborted, client)
				}
			} catch {
				// Observing never fails the request.
			}
		}

		response.once('finish', () => onDone(false))
		response.once('close', () => onDone(!response.writableFinished))

		next()
	}
}
