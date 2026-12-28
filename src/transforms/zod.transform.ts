import type { PipeTransform, Type } from '@nestjs/common'
import { BadRequestException } from '@nestjs/common'
import { createZodValidationPipe } from 'nestjs-zod'
import type { z } from 'zod'

/** The stable code of every request that fails schema validation (400). */
export const VALIDATION_EXCEPTION_CODE = 'validation.invalid_payload'

/** The human message that goes with {@link VALIDATION_EXCEPTION_CODE}. */
export const VALIDATION_EXCEPTION_MESSAGE = 'Invalid payload'

/**
 * A custom issue's stable snake_case code: `params.code`, as
 * `@turystack/query-dsl` and `@turystack/fields` set it.
 */
const paramsCodeOf = (issue: z.core.$ZodIssue): string | undefined => {
	const code = (
		issue as {
			params?: {
				code?: unknown
			}
		}
	).params?.code

	return typeof code === 'string' && code !== '' ? code : undefined
}

/**
 * A sentence for a code whose issue carries no message: the snake_case name
 * after the last `.`, words split on `_` — `pagination_integer_invalid` reads
 * `Pagination integer invalid`. The client translates by `code`.
 */
export function issueMessage(code: string): string {
	if (code === 'custom') {
		return 'Invalid value'
	}

	const words = code
		.slice(code.lastIndexOf('.') + 1)
		.replaceAll('_', ' ')
		.trim()
		.toLowerCase()

	return words === ''
		? 'Invalid value'
		: words.charAt(0).toUpperCase() + words.slice(1)
}

/**
 * Creates a `BadRequestException` with structured Zod validation errors.
 *
 * Each item of `errors` carries the issue's stable code: `params.code` of a
 * custom issue when it has one (`@turystack/query-dsl` keeps its codes there —
 * `pagination_integer_invalid`), else Zod's own code (`invalid_type`). `message`
 * is never empty: a coded issue — whose message Zod fills with a generic
 * `Invalid input` — and an issue without one read {@link issueMessage} of the
 * code (`Pagination integer invalid`); any other keeps Zod's message.
 *
 * Response shape:
 * ```json
 * {
 *   "status_code": 400,
 *   "code": "validation.invalid_payload",
 *   "message": "Invalid payload",
 *   "errors": [{ "code": "invalid_type", "message": "Required", "path": "name" }]
 * }
 * ```
 */
export function createZodValidationException(error: unknown) {
	const zodError = error as z.ZodError

	const errors = zodError.issues.map((issue) => {
		const paramsCode = paramsCodeOf(issue)
		const code = paramsCode ?? issue.code

		return {
			code,
			// A coded issue's message is left empty on purpose and Zod fills it
			// with its generic `Invalid input`: the code's sentence says more.
			message:
				paramsCode !== undefined || !issue.message
					? issueMessage(code)
					: issue.message,
			path: issue.path.join('.'),
		}
	})

	return new BadRequestException({
		code: VALIDATION_EXCEPTION_CODE,
		errors,
		message: VALIDATION_EXCEPTION_MESSAGE,
		status_code: 400,
	})
}

/** Global validation pipe (auto-configured by {@link Server.create}). Uses {@link createZodValidationException} for error formatting. */
export const ZodValidationTransform: Type<PipeTransform> =
	createZodValidationPipe({
		createValidationException: createZodValidationException,
	})
