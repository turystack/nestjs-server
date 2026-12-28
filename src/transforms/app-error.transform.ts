import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common'
import { Catch, HttpException, Logger } from '@nestjs/common'
import type { Response } from 'express'

import { recordResponseCode } from '@/access-log.middleware.js'
import { CORRELATION_ID_HEADER } from '@/correlation.middleware.js'

type AppErrorShape = Error & {
	statusCode: number
	code: string
	metadata?: Record<string, unknown>
}

const isAppError = (exception: unknown): exception is AppErrorShape =>
	exception instanceof Error &&
	typeof (exception as AppErrorShape).statusCode === 'number' &&
	typeof (exception as AppErrorShape).code === 'string'

/**
 * Set by the library that raised the error once it logged the failure itself
 * (`markLogged` of `@turystack/exceptions`): read duck-typed, like the error.
 */
const wasLogged = (exception: AppErrorShape): boolean =>
	(
		exception as {
			logged?: unknown
		}
	).logged === true

/** Masks a log line — `createRedactor()` of `@turystack/nestjs-logger`. */
export type LogRedactor = (value: unknown) => unknown

export type AppErrorTransformOptions = {
	/**
	 * `true` when the access log of `@turystack/nestjs-server` writes the
	 * request's line (`Server.create` wires both). That line already says the
	 * method, route, status and `code`, so an `AppError` below 500 is logged
	 * here only when it carries what the summary cannot — its `metadata`, or
	 * operator fields (a table, a lock key). Every error's `code` is handed to
	 * the access line.
	 */
	accessLog?: boolean
	/**
	 * `true` when Nest's lines go through the `LoggerService` of
	 * `@turystack/nestjs-logger` (`LoggerModule` registered, as `Server.create`
	 * wires it): that logger masks the line and adds `request_id` from the
	 * request context. Otherwise the transform reads `request_id` from the
	 * correlation header the response echoes.
	 */
	appLogger?: boolean
	/**
	 * Masks the line before Nest's console logger prints it, when no app logger
	 * does. `Server.create` passes the logger's default redactor when the
	 * package is installed without `LoggerModule`.
	 */
	redact?: LogRedactor
}

/**
 * Codes logged at `debug`, not `warn`: expected on every request — an expired
 * access token answers `access.unauthorized` until the client refreshes it.
 */
export const DEBUG_LOGGED_CODES: ReadonlySet<string> = new Set([
	'access.unauthorized',
])

/**
 * What of the instance never reaches the line as an internal field: the
 * envelope the line writes itself, the `metadata` it writes under its own key,
 * and the `logged` flag.
 */
const NOT_INTERNAL: ReadonlySet<string> = new Set([
	'code',
	'logged',
	'message',
	'metadata',
	'name',
	'stack',
	'statusCode',
])

/**
 * The plain fields the error class declares for the operator — the table, the
 * lock key, the client, the template — keyed snake_case (`lockKey` →
 * `lock_key`, `timeoutMilliseconds` → `timeout_milliseconds`). A `cause` is
 * kept as it is when it is a fixed code (`ECONNREFUSED`, `23505`) or a plain
 * object (keyed data: its keys go through the redact like the `metadata`). An
 * error as cause logs its name, and its `code` as `cause_code` when it has one.
 * Free text with no key — an error's message, a sentence as cause — is left
 * out, its kind written instead (`TypeError`, `string`): the redact masks a
 * secret by its key, never inside a sentence (`password=… rejected`). An
 * instance (a socket, an SDK's config) logs its class name.
 */
const internalFields = (exception: AppErrorShape): Record<string, unknown> => {
	const fields: Record<string, unknown> = {}

	for (const [key, value] of Object.entries(exception)) {
		const isNotInternal = NOT_INTERNAL.has(key)

		if (isNotInternal || value === undefined) {
			continue
		}

		if (key === 'cause') {
			if (value instanceof Error) {
				const causeCode = (
					value as Error & {
						code?: unknown
					}
				).code

				fields.cause = value.name

				if (typeof causeCode === 'string' || typeof causeCode === 'number') {
					fields.cause_code = causeCode
				}
			} else if (isCodeShaped(value) || isPlainObject(value)) {
				fields.cause = value
			} else if (value !== null) {
				// Free text or an instance (a socket, an SDK's config): its kind.
				fields.cause =
					typeof value === 'object'
						? ((value as object).constructor?.name ?? 'Object')
						: typeof value
			}

			continue
		}

		// The log contract is snake_case: `lockKey` is logged `lock_key`.
		fields[toSnakeCase(key)] = value
	}

	return fields
}

/**
 * The error's `metadata` — the body it answers beside the envelope — when it
 * holds anything: logged whole under `metadata`, through the redact like the
 * rest of the line (a secret key is masked; a contact field is not).
 */
const loggedMetadata = (
	exception: AppErrorShape,
): Record<string, unknown> | undefined => {
	const metadata = exception.metadata
	const hasMetadata =
		typeof metadata === 'object' &&
		metadata !== null &&
		Object.keys(metadata).length > 0

	return hasMetadata ? metadata : undefined
}

/** A fixed code (`ECONNREFUSED`, `23505`, `ETIMEDOUT`), not a sentence. */
function isCodeShaped(value: unknown): boolean {
	return (
		typeof value === 'number' ||
		(typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value))
	)
}

/** An object literal: keyed data the redact reads, not an instance. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) {
		return false
	}

	const prototype = Object.getPrototypeOf(value)

	return prototype === Object.prototype || prototype === null
}

const CATEGORY_CODES: Record<number, string> = {
	400: 'BAD_REQUEST',
	401: 'UNAUTHORIZED',
	403: 'FORBIDDEN',
	404: 'NOT_FOUND',
	405: 'METHOD_NOT_ALLOWED',
	406: 'NOT_ACCEPTABLE',
	408: 'REQUEST_TIMEOUT',
	409: 'CONFLICT',
	410: 'GONE',
	412: 'PRECONDITION_FAILED',
	413: 'PAYLOAD_TOO_LARGE',
	415: 'UNSUPPORTED_MEDIA_TYPE',
	422: 'UNPROCESSABLE_ENTITY',
	429: 'TOO_MANY_REQUESTS',
	500: 'INTERNAL_SERVER_ERROR',
	501: 'NOT_IMPLEMENTED',
	502: 'BAD_GATEWAY',
	503: 'SERVICE_UNAVAILABLE',
	504: 'GATEWAY_TIMEOUT',
}

/**
 * The category code of an HTTP status, spelled like the category classes of
 * `@turystack/exceptions`: 404 → `NOT_FOUND`, 409 → `CONFLICT`. A fixed map,
 * so a runtime's reason phrases never change the contract; a status not in it
 * reads `INTERNAL_SERVER_ERROR` from 500 up and `BAD_REQUEST` below.
 */
export function statusCategoryCode(status: number): string {
	return (
		CATEGORY_CODES[status] ??
		(status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST')
	)
}

/**
 * `retryAfter` → `retry_after`, `HTTPStatus` → `http_status`; a key already
 * snake_case is left as it is.
 */
function toSnakeCase(key: string): string {
	return key
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.toLowerCase()
}

/**
 * The top-level keys of an `HttpException` body in snake_case, without
 * mutating it. When two keys meet on one name (`retryAfter`, `retry_after`),
 * the one already spelled for the wire wins.
 */
function snakeCaseKeys(raw: Record<string, unknown>): Record<string, unknown> {
	const fields: Record<string, unknown> = {}

	for (const [key, value] of Object.entries(raw)) {
		const name = toSnakeCase(key)
		const wireSpellingExists = Object.hasOwn(raw, name)

		if (name !== key && wireSpellingExists) {
			continue
		}

		fields[name] = value
	}

	return fields
}

/**
 * The `type` of the errors `body-parser` raises for a request it refuses —
 * plain `http-errors`, not `HttpException`, so they would otherwise answer 500.
 */
export const BODY_PARSER_ERROR_TYPES: ReadonlySet<string> = new Set([
	'charset.unsupported',
	'encoding.unsupported',
	'entity.parse.failed',
	'entity.too.large',
	'entity.verify.failed',
	'parameters.too.many',
	'request.aborted',
	'request.size.invalid',
])

type BodyParserError = {
	message: string
	status: number
	type: string
}

/**
 * A body-parser refusal: a known `type` and a 4xx `status` (or `statusCode`).
 * Anything else — a 5xx such as `stream.not.readable` included — is not the
 * caller's fault and stays a 500.
 */
function bodyParserErrorOf(exception: unknown): BodyParserError | undefined {
	if (!(exception instanceof Error)) {
		return undefined
	}

	const { status, statusCode, type } = exception as Error & {
		status?: unknown
		statusCode?: unknown
		type?: unknown
	}
	const code = typeof status === 'number' ? status : statusCode

	if (typeof type !== 'string') {
		return undefined
	}

	const isBodyParserError = BODY_PARSER_ERROR_TYPES.has(type)

	if (
		!isBodyParserError ||
		typeof code !== 'number' ||
		code < 400 ||
		code > 499
	) {
		return undefined
	}

	return {
		message: exception.message,
		status: code,
		type,
	}
}

/**
 * Global exception filter that maps every error to the documented body shape
 * `{ status_code, code, message, ...metadata }` — no message translation:
 * the code IS the contract (typed app-side via `InferExceptionCodes`). No
 * body leaves without a string `code`.
 *
 * - `AppError` from `@turystack/exceptions` (duck-typed, so any copy of the
 *   package matches): status/code/metadata come from the error itself — a
 *   catalogue code (`order.already_paid`) or a category code (`CONFLICT`).
 * - `HttpException`: Nest's own body, keeping a `code` it already carries
 *   (`validation.invalid_payload`); otherwise the status' category code.
 *   The wire is snake_case: Nest's own `statusCode` leaves as `status_code`,
 *   every other top-level key is renamed (`retryAfter` → `retry_after`), and
 *   Nest's reason phrase `error` (`"Not Found"`) is dropped — `code` says it.
 *   It is logged when it says more than the access line: a body beyond the
 *   envelope (`errors[]`, under `metadata`), a message of its own, or a
 *   status from 500 up (with the stack); a bare 4xx is left to the access line.
 * - A request the body parser refused ({@link BODY_PARSER_ERROR_TYPES}: a body
 *   over the limit, an unsupported charset): its 4xx status and category code
 *   (`413 PAYLOAD_TOO_LARGE`), logged at `warn` without the stack.
 * - Anything else: logged and returned as a 500 `INTERNAL_SERVER_ERROR`.
 *
 * The body of an `AppError` is `metadata` and nothing else of the instance:
 * what the caller can act on. What only an operator needs — the table, the
 * lock key, the circuit, the client — is a plain field of the error, and
 * reaches the log line, never the body. A `metadata.retry_after` that is a
 * whole number of seconds (`retryAfter()` of `@turystack/exceptions`) is also
 * written as the `Retry-After` header.
 *
 * The log line of an `AppError` carries `code`, `status_code`, `name`,
 * `request_id`, the plain fields — snake_case like the body (roadmap 08) — and
 * the `metadata` whole under its own key (`iam.already_registered` logs the
 * `email` it answers), through the app logger's redact when there is one: the
 * redact masks secrets (`password`, `token`), never contact fields. The level:
 *
 * - from 500 up, `error` with the stack — unless the library that raised it
 *   already logged the failure (`http request`, `email failed`) and flagged it
 *   `logged`: then nothing when it has no `metadata` — the failure has its
 *   line — and, when it has one, a line without the stack that carries it;
 * - below 500, `warn`, no stack;
 * - a code of {@link DEBUG_LOGGED_CODES} (`access.unauthorized`), `debug`.
 *
 * With `accessLog` (as `Server.create` wires it) the request's access line is
 * the summary — route, status, `code` — and this line the detail: an `AppError`
 * below 500 without plain fields nor `metadata` has nothing to add and is not
 * logged here.
 * Every error's `code` is handed to the access line.
 */
@Catch()
export class AppErrorTransform implements ExceptionFilter {
	private readonly _logger = new Logger('Exceptions')

	constructor(private readonly _options: AppErrorTransformOptions = {}) {}

	catch(exception: unknown, host: ArgumentsHost) {
		const response = host.switchToHttp().getResponse<Response>()

		if (response.headersSent) {
			return
		}

		const exceptionIsAppError = isAppError(exception)

		if (exceptionIsAppError) {
			recordResponseCode(response, exception.code)
			this._logAppError(exception, response)
			writeRetryAfter(exception, response)
			response.status(exception.statusCode).json({
				...exception.metadata,
				code: exception.code,
				message: exception.message,
				status_code: exception.statusCode,
			})
			return
		}

		if (exception instanceof HttpException) {
			const status = exception.getStatus()
			const raw = exception.getResponse()
			const rawIsArray = Array.isArray(raw)
			const fields: Record<string, unknown> =
				typeof raw === 'object' && raw !== null && !rawIsArray
					? snakeCaseKeys(raw as Record<string, unknown>)
					: {
							message: typeof raw === 'string' ? raw : exception.message,
						}
			// Nest's own envelope keys (`statusCode` → `status_code`, the reason
			// phrase `error`) are not the caller's: the status is written below,
			// and the phrase is what `code` already says.
			delete fields.error
			const body: Record<string, unknown> = {
				...fields,
				status_code: status,
			}

			if (typeof body.code !== 'string') {
				body.code = statusCategoryCode(status)
			}

			recordResponseCode(response, body.code as string)
			this._logHttpException(exception, body, response)
			response.status(status).json(body)
			return
		}

		const parserError = bodyParserErrorOf(exception)

		if (parserError) {
			const code = statusCategoryCode(parserError.status)

			recordResponseCode(response, code)
			const requestId = this._options.appLogger
				? undefined
				: requestIdOf(response)

			this._logger.warn(
				this._masked({
					code,
					message: parserError.message,
					...(requestId !== undefined && {
						request_id: requestId,
					}),
					status_code: parserError.status,
					type: parserError.type,
				}),
			)
			response.status(parserError.status).json({
				code,
				message: parserError.message,
				status_code: parserError.status,
			})
			return
		}

		recordResponseCode(response, 'INTERNAL_SERVER_ERROR')
		this._logger.error(exception)
		response.status(500).json({
			code: 'INTERNAL_SERVER_ERROR',
			message: 'Internal Server Error',
			status_code: 500,
		})
	}

	private _logAppError(exception: AppErrorShape, response: Response): void {
		const alreadyLogged = wasLogged(exception)
		const metadata = loggedMetadata(exception)

		// The library's own line has the failure but not the `metadata`: an
		// error flagged `logged` is written again only to carry it.
		if (alreadyLogged && metadata === undefined) {
			return
		}

		const fields = internalFields(exception)
		const summarizedByAccessLog =
			this._options.accessLog === true &&
			exception.statusCode < 500 &&
			Object.keys(fields).length === 0 &&
			metadata === undefined

		if (summarizedByAccessLog) {
			return
		}

		const isDebugCode = DEBUG_LOGGED_CODES.has(exception.code)
		const level = isDebugCode
			? 'debug'
			: exception.statusCode >= 500
				? 'error'
				: 'warn'
		const requestId = this._options.appLogger
			? undefined
			: requestIdOf(response)
		const line = {
			...fields,
			code: exception.code,
			message: exception.message,
			...(metadata !== undefined && {
				metadata,
			}),
			name: exception.name,
			...(requestId !== undefined && {
				request_id: requestId,
			}),
			status_code: exception.statusCode,
			// A flagged error's stack is on the library's line already.
			...(level === 'error' &&
				!alreadyLogged && {
					stack: exception.stack,
				}),
		}

		this._logger[level](this._masked(line))
	}

	/**
	 * An `HttpException`'s line, written when it says more than the access line
	 * does: a body beyond the envelope (the `errors[]` of
	 * `validation.invalid_payload`), under `metadata`; a message of its own
	 * (`Order ord-1 not found`, not Nest's `Not Found`); a status from 500 up,
	 * always, with the stack. A message that is not a string (a list of
	 * failures) goes under `metadata.message`, the line's `message` being the
	 * `code`. `warn` below 500, `error` from 500 up, through the redact. A bare
	 * one below 500 (`new NotFoundException()`) writes nothing here.
	 */
	private _logHttpException(
		exception: HttpException,
		body: Record<string, unknown>,
		response: Response,
	): void {
		const { code, message, status_code: statusCode, ...rest } = body
		const status = statusCode as number
		const messageIsText = typeof message === 'string'
		const metadata: Record<string, unknown> = messageIsText
			? rest
			: {
					...rest,
					message,
				}
		const hasMetadata = Object.keys(metadata).length > 0
		const hasOwnMessage =
			messageIsText && !isReasonPhrase(message as string, status)
		const isServerError = status >= 500

		if (!hasMetadata && !hasOwnMessage && !isServerError) {
			return
		}

		const isDebugCode = DEBUG_LOGGED_CODES.has(code as string)
		const level = isDebugCode ? 'debug' : isServerError ? 'error' : 'warn'
		const requestId = this._options.appLogger
			? undefined
			: requestIdOf(response)

		this._logger[level](
			this._masked({
				code,
				message: messageIsText ? message : code,
				...(hasMetadata && {
					metadata,
				}),
				name: exception.name,
				...(requestId !== undefined && {
					request_id: requestId,
				}),
				status_code: status,
				...(level === 'error' && {
					stack: exception.stack,
				}),
			}),
		)
	}

	/**
	 * The line through the fallback redact. A redact that throws — a getter on
	 * a field — leaves the envelope only, never the unmasked fields, and says
	 * so in `log_error`.
	 */
	private _masked(line: Record<string, unknown>): Record<string, unknown> {
		const redact = this._options.redact

		if (!redact) {
			return line
		}

		try {
			return redact(line) as Record<string, unknown>
		} catch {
			const { code, message, name, request_id, status_code } = line

			return {
				code,
				log_error: 'fields dropped: the redact failed',
				message,
				name,
				...(request_id !== undefined && {
					request_id,
				}),
				status_code,
			}
		}
	}
}

/**
 * Nest's router 404 for a path no route answered: `Cannot GET /raw/path?query`
 * — the raw URL, which the log never writes (a token rides in it).
 */
const ROUTE_NOT_FOUND_MESSAGE = /^Cannot [A-Z]+ \//

/**
 * Whether a message is only Nest's own for the status — its reason phrase
 * (`Not Found` for 404), or its router's not-found line — and so says nothing
 * the access line's `code` does not.
 */
function isReasonPhrase(message: string, status: number): boolean {
	const isRouteNotFound =
		status === 404 && ROUTE_NOT_FOUND_MESSAGE.test(message)

	if (isRouteNotFound) {
		return true
	}

	const normalized = message.replace(/[\s_-]/g, '').toLowerCase()
	const phrase = statusCategoryCode(status).replace(/_/g, '').toLowerCase()

	return normalized === phrase
}

/**
 * `Retry-After`, in seconds, for an error whose metadata says when to retry —
 * `retryAfter()` of `@turystack/exceptions` writes `retry_after` as a whole
 * number of seconds. The body carries it too; the header is what an HTTP
 * client, a proxy and a generic retry policy read (`Server.create` exposes it
 * to a cross-origin client). Anything but a whole, non-negative number is not
 * a wait and writes nothing.
 */
function writeRetryAfter(exception: AppErrorShape, response: Response): void {
	const seconds = exception.metadata?.retry_after
	const isWait =
		typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 0

	if (!isWait) {
		return
	}

	const header = response as Partial<Pick<Response, 'setHeader'>>

	header.setHeader?.('Retry-After', String(seconds))
}

/**
 * The request's id as the correlation middleware echoed it on the response;
 * `undefined` without `@turystack/nestjs-context`.
 */
function requestIdOf(response: Response): string | undefined {
	const value = (response as Partial<Pick<Response, 'getHeader'>>).getHeader?.(
		CORRELATION_ID_HEADER,
	)

	return typeof value === 'string' ? value : undefined
}
