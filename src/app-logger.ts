import type {
	INestApplicationContext,
	LoggerService,
	LogLevel,
} from '@nestjs/common'

import { findInstance } from '@/find-instance.js'

/** The methods of `@turystack/nestjs-logger`'s `LoggerService` used here. */
type AppLogger = Record<LogLevel, (message: never, metadata?: unknown) => void>

/** `@turystack/nestjs-logger`'s `CALLER_FIELDS_KEY`, which is an optional peer. */
const CALLER_FIELDS_KEY = 'caller_fields'

const isRecord = (value: unknown): value is Record<string, unknown> => {
	if (typeof value !== 'object' || value === null) {
		return false
	}

	const isArray = Array.isArray(value)

	return !isArray && !(value instanceof Error)
}

/**
 * Turns Nest's `(message, ...optionalParams)` into the logger's
 * `(message, metadata)`. Nest appends the caller's context — `RoutesResolver`,
 * `Exceptions` — as the last string, the way its `ConsoleLogger` reads it; it
 * becomes `context`. For `error` and `fatal` a string before it is the stack.
 */
function toLoggerArguments(
	parameters: unknown[],
	stackFirst: boolean,
): unknown {
	const rest = [
		...parameters,
	]
	const lastParameter = rest.at(-1)
	const context =
		typeof lastParameter === 'string' && rest.length > 0
			? (rest.pop() as string)
			: undefined

	while (rest.length > 0) {
		const trailingParameter = rest.at(-1)

		if (trailingParameter !== undefined) {
			break
		}

		rest.pop()
	}

	const stack =
		stackFirst && rest.length === 1 && typeof rest[0] === 'string'
			? (rest.shift() as string)
			: undefined
	const payload = rest.length > 1 ? rest : rest[0]
	const fields = {
		...(context && {
			context,
		}),
		...(stack && {
			stack,
		}),
	}

	const hasFields = Object.keys(fields).length > 0

	if (payload === undefined) {
		return hasFields ? fields : undefined
	}

	if (!hasFields) {
		return payload
	}

	const payloadIsRecord = isRecord(payload)

	if (!payloadIsRecord) {
		return {
			...fields,
			value: payload,
		}
	}

	// Nest's `context` and `stack` win the top level; a payload's own value
	// for either is kept under `caller_fields`, as the logger does for the
	// context fields, rather than dropped.
	const clashing = Object.fromEntries(
		Object.keys(fields)
			.filter((key) => Object.hasOwn(payload, key))
			.map((key) => [
				key,
				payload[key],
			]),
	)

	const hasClashing = Object.keys(clashing).length > 0
	const callerFields = payload[CALLER_FIELDS_KEY]
	const callerFieldsIsRecord = isRecord(callerFields)

	return {
		...payload,
		...fields,
		...(hasClashing && {
			[CALLER_FIELDS_KEY]: {
				...(callerFieldsIsRecord
					? callerFields
					: callerFields === undefined
						? {}
						: {
								[CALLER_FIELDS_KEY]: callerFields,
							}),
				...clashing,
			},
		}),
	}
}

/**
 * What an object given as the message is logged as — its own string
 * `message`, else its class name — and the payload it becomes. Mirrors the
 * logger's own rule, so the line reads the same whichever way it came in.
 */
function fromRecord(record: Record<string, unknown>): [
	string,
	Record<string, unknown>,
] {
	if (typeof record.message === 'string') {
		const { message, ...fields } = record

		return [
			message,
			fields,
		]
	}

	return [
		Object.getPrototypeOf(record)?.constructor?.name ?? 'Object',
		record,
	]
}

/**
 * Adapts the app logger to the shape Nest's `Logger` calls. An object given as
 * the message — `new Logger('X').log({ event })` — is the payload, not
 * `"[object Object]"`.
 */
function forNest(logger: AppLogger): LoggerService {
	const level =
		(name: keyof AppLogger, stackFirst = false) =>
		(message: unknown, ...parameters: unknown[]) => {
			const messageIsRecord = isRecord(message)

			if (!messageIsRecord) {
				logger[name](
					message as never,
					toLoggerArguments(parameters, stackFirst),
				)
				return
			}

			const [text, payload] = fromRecord(message)

			logger[name](
				text as never,
				toLoggerArguments(
					[
						payload,
						...parameters,
					],
					stackFirst,
				),
			)
		}

	return {
		debug: level('debug'),
		error: level('error', true),
		fatal: level('fatal', true),
		log: level('log'),
		verbose: level('verbose'),
		warn: level('warn'),
	}
}

/**
 * Returns the `LoggerService` of `@turystack/nestjs-logger`, adapted for
 * `app.useLogger`, when the app registered `LoggerModule`. Nest's own logs —
 * the bootstrap lines, and the unexpected errors `AppErrorTransform` logs —
 * then come out masked, as one JSON line, with the request's context fields.
 *
 * `undefined` when the package is not installed or the module not registered:
 * the logger is an optional peer, and Nest keeps its console logger.
 */
export async function resolveAppLogger(
	app: INestApplicationContext,
): Promise<LoggerService | undefined> {
	const AppLoggerService = await loadLoggerService()
	if (!AppLoggerService) {
		return undefined
	}

	const logger = findInstance(app, AppLoggerService)

	return logger ? forNest(logger) : undefined
}

/**
 * `undefined` when the optional peer is not installed. The import sits in a
 * `try`: a bundler accepts an unresolvable literal `import()` only there.
 */
async function loadLoggerService() {
	try {
		const { LoggerService } = await import('@turystack/nestjs-logger')

		return LoggerService
	} catch {
		return undefined
	}
}

/**
 * The default masking pass of `@turystack/nestjs-logger`, for the lines Nest's
 * console logger prints when the package is installed but `LoggerModule` is
 * not registered. `undefined` when the package is not installed.
 */
export async function loadDefaultRedactor(): Promise<
	((value: unknown) => unknown) | undefined
> {
	try {
		const { createRedactor } = await import('@turystack/nestjs-logger')

		return typeof createRedactor === 'function' ? createRedactor() : undefined
	} catch {
		return undefined
	}
}
