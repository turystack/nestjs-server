import { createParamDecorator, type ExecutionContext } from '@nestjs/common'
import type { z } from 'zod'

import { clientIpOf } from '@/access-log.middleware.js'

import { createZodValidationException } from '@/transforms/zod.transform.js'

/** Zod schemas for each part of an incoming HTTP request. */
export type RequestSchema = {
	/** Query-string validation schema. */
	query?: z.ZodType
	/** URL path-parameter validation schema. */
	pathParameters?: z.ZodType
	/** Request body validation schema. */
	body?: z.ZodType
	/** Header validation schema. */
	headers?: z.ZodType
}

/**
 * Inferred type of a validated request.
 *
 * Use with the {@link Request} parameter decorator.
 *
 * @example
 * ```ts
 * const schema = createRequestSchema({
 *   pathParameters: z.object({ user_id: PrefixedIdSchema('usr') }),
 * })
 *
 * async handler(@Request(schema) request: RequestInput<typeof schema>) {
 *   request.pathParameters.user_id // `usr_${string}` (validated)
 *   request.rawBody   // Buffer
 * }
 * ```
 */
export type RequestInput<
	T extends Omit<RequestSchema, 'request'> = RequestSchema,
> = {
	query: T['query'] extends z.ZodType ? z.infer<T['query']> : undefined
	pathParameters: T['pathParameters'] extends z.ZodType
		? z.infer<T['pathParameters']>
		: undefined
	body: T['body'] extends z.ZodType ? z.infer<T['body']> : undefined
	headers: T['headers'] extends z.ZodType
		? z.infer<T['headers']>
		: Record<string, string>
	/**
	 * The client's IP, from the same source as the access log's `ip_address`
	 * (`clientIpOf`): `request.ip` with the `trust proxy` of `Server.create`
	 * (one hop) — the last `x-forwarded-for` entry, or the socket's address
	 * without the header. A leading entry the client wrote is ignored. `null`
	 * when the socket has no address.
	 */
	ip: string | null
	/** Raw request body buffer (useful for webhook signature verification). */
	rawBody: Buffer
}

function parseRequestPart<T extends z.ZodSchema>(
	schema: T,
	data: unknown,
): z.infer<T> {
	const result = schema.safeParse(data)

	if (!result.success) {
		throw createZodValidationException(result.error)
	}

	return result.data
}

/**
 * Identity helper that returns the schema as-is while preserving its type.
 * Use to define request schemas for {@link Request}.
 *
 * @example
 * ```ts
 * const schema = createRequestSchema({
 *   pathParameters: z.object({ user_id: PrefixedIdSchema('usr') }),
 *   body: z.object({ name: z.string() }),
 * })
 * ```
 */
export function createRequestSchema<T extends RequestSchema>(schema: T) {
	return schema
}

/**
 * Parameter decorator that parses and validates the incoming HTTP request
 * using the provided Zod schemas.
 *
 * Validates `pathParameters`, `query`, `body`, and `headers` independently and
 * throws a structured {@link BadRequestException} on validation failure.
 *
 * @param schema - Request schema created with {@link createRequestSchema}.
 *
 * @example
 * ```ts
 * import { PrefixedIdSchema } from '@turystack/fields'
 * import { Request, createRequestSchema, type RequestInput } from '@turystack/nestjs-server'
 *
 * const schema = createRequestSchema({
 *   pathParameters: z.object({ user_id: PrefixedIdSchema('usr') }),
 * })
 *
 * async getUser(@Request(schema) request: RequestInput<typeof schema>) {
 *   request.pathParameters.user_id // `usr_${string}` (validated)
 * }
 * ```
 */
export const requestFactory = <T extends RequestSchema>(
	schema: T | undefined,
	executionContext: ExecutionContext,
): RequestInput<T> => {
	const request = executionContext.switchToHttp().getRequest()

	const result: Record<string, unknown> = {
		body: undefined,
		headers: request.headers,
		ip: clientIpOf(request) ?? null,
		pathParameters: undefined,
		query: undefined,
		rawBody: request.rawBody,
	}

	if (schema?.headers) {
		result.headers = parseRequestPart(schema.headers, request.headers)
	}

	if (schema?.pathParameters) {
		result.pathParameters = parseRequestPart(
			schema.pathParameters,
			request.params,
		)
	}

	if (schema?.query) {
		result.query = parseRequestPart(schema.query, request.query)
	}

	if (schema?.body) {
		result.body = parseRequestPart(schema.body, request.body)
	}

	return result as RequestInput<T>
}

export const Request = <T extends RequestSchema>(schema?: T) =>
	createParamDecorator((_data: unknown, executionContext: ExecutionContext) =>
		requestFactory(schema, executionContext),
	)()
