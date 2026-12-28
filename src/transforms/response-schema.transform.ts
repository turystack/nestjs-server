import type {
	CallHandler,
	ExecutionContext,
	NestInterceptor,
} from '@nestjs/common'
import { StreamableFile } from '@nestjs/common'
import {
	RESPONSE_PASSTHROUGH_METADATA,
	ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants.js'
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum.js'
import type { Observable } from 'rxjs'
import { map } from 'rxjs/operators'
import type { z } from 'zod'

/**
 * A handler's result its own response schema refuses: a bug, never a 4xx.
 *
 * Only the route, the status and the issue codes. A Zod issue carries record
 * keys in its path and a refine's message, and either can be a person's data.
 */
export class ResponseSchemaError extends Error {
	constructor(route: string, status: number, error: z.ZodError) {
		super(
			`[Route] ${route} answered what its ${status} schema refuses: ${[
				...new Set(error.issues.map((issue) => issue.code)),
			].join(', ')}`,
		)
		this.name = 'ResponseSchemaError'
	}
}

/** A handler that holds `@Res()` sends for itself: nothing comes back here. */
function writesItsOwnResponse(context: ExecutionContext): boolean {
	const owner = context.getClass()
	const handler = context.getHandler().name
	const parameters = (Reflect.getMetadata(
		ROUTE_ARGS_METADATA,
		owner,
		handler,
	) ?? {}) as Record<string, unknown>
	const holdsResponse = Object.keys(parameters).some((key) =>
		key.startsWith(`${RouteParamtypes.RESPONSE}:`),
	)

	if (!holdsResponse) {
		return false
	}

	const isPassthrough = Reflect.getMetadata(
		RESPONSE_PASSTHROUGH_METADATA,
		owner,
		handler,
	)

	return !isPassthrough
}

type Keyed = Record<PropertyKey, unknown>

const hasWireForm = (value: unknown): value is Keyed =>
	typeof value === 'object' &&
	value !== null &&
	typeof (value as Keyed).toJSON === 'function'

/** What `JSON.stringify` would send, or the value itself when it cannot. */
function wireForm(value: unknown): unknown {
	try {
		return JSON.parse(JSON.stringify(value))
	} catch {
		return value
	}
}

/** A copy that keeps the prototype, so an entity's getters keep answering. */
function shallowCopy(value: object): object {
	const valueIsArray = Array.isArray(value)

	return valueIsArray
		? [
				...value,
			]
		: Object.assign(Object.create(Object.getPrototypeOf(value)), value)
}

/**
 * `value` with the first thing on `path` that has a wire form replaced by it,
 * copying what it walks through. The same value when nothing on it does.
 */
function atWireForm(value: unknown, path: readonly PropertyKey[]): unknown {
	const valueHasWireForm = hasWireForm(value)

	if (valueHasWireForm) {
		return wireForm(value)
	}

	const [key, ...rest] = path

	if (key === undefined || typeof value !== 'object' || value === null) {
		return value
	}

	const inner = (value as Keyed)[key]
	const next = atWireForm(inner, rest)

	if (next === inner) {
		return value
	}

	const copy = shallowCopy(value) as Keyed

	Object.defineProperty(copy, key, {
		configurable: true,
		enumerable: true,
		value: next,
		writable: true,
	})

	return copy
}

/** A chain of `toJSON()` never needs more passes than a response has levels. */
const MAX_PASSES = 8

/**
 * Makes a route's 200/201/202 schema true: `@Route` used to publish it and send
 * whatever the handler returned, so a field added to an entity left the API
 * while the document said otherwise (`ARC-CTR-10`).
 *
 * The result is parsed before it goes out, against the schema of the status the
 * response really has: a handler may set another one through a passthrough
 * `@Res()`, and a status with no schema has nothing to enforce. Keys the schema
 * does not name are stripped; a result it refuses throws, so the exception
 * filter logs it and answers 500. Never a silent pass, because that answer
 * breaks a frontend validated against the schema.
 *
 * A handler may return an entity or a `Date`. Each value is read as it is, which
 * suits `z.date()` and an entity's own fields; where the schema refuses one, its
 * `toJSON()` form is tried, which suits a `z.string()` date. Per value, so
 * `{ a: z.date(), b: z.string() }` takes two dates. Last, the whole result as
 * the wire would carry it, for a class where the schema wants a plain record.
 *
 * The limit of parsing: a `z.union([A, B])` answers with the first branch that
 * accepts, so with A a subset of B the fields only B names are stripped. Order
 * the branches from the widest, or discriminate them.
 *
 * Applied per route, so it is the innermost interceptor: on the way out it runs
 * before `ResponseBlacklistTransform` and `ResponseFieldsTransform`, which is
 * what lets `?fields=` return part of what the schema requires.
 */
export class ResponseSchemaTransform implements NestInterceptor {
	constructor(
		private readonly schemas: Partial<Record<number, z.ZodSchema>>,
		private readonly route: string,
	) {}

	intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
		const handlerWritesResponse = writesItsOwnResponse(context)

		if (handlerWritesResponse) {
			return next.handle()
		}

		const response = context.switchToHttp().getResponse<{
			statusCode: number
		}>()

		return next.handle().pipe(
			map((value) => {
				const schema = this.schemas[response.statusCode]

				return schema ? this.enforce(value, schema, response.statusCode) : value
			}),
		)
	}

	private enforce(
		value: unknown,
		schema: z.ZodSchema,
		status: number,
	): unknown {
		if (value instanceof StreamableFile) {
			return value
		}

		let candidate = value

		for (let pass = 0; ; pass += 1) {
			const result = schema.safeParse(candidate)

			if (result.success) {
				return result.data
			}

			const before = candidate

			for (const issue of result.error.issues) {
				candidate = atWireForm(candidate, issue.path)
			}

			if (candidate === before || pass === MAX_PASSES) {
				const whole = schema.safeParse(wireForm(candidate))

				if (whole.success) {
					return whole.data
				}

				throw new ResponseSchemaError(this.route, status, result.error)
			}
		}
	}
}
