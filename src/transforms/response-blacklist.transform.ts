import type {
	CallHandler,
	ExecutionContext,
	NestInterceptor,
} from '@nestjs/common'
import { Injectable, StreamableFile } from '@nestjs/common'
import type { Observable } from 'rxjs'
import { map } from 'rxjs/operators'

/**
 * Keys stripped from every HTTP response, at any depth.
 *
 * Security-critical: this list is the last line of defense against
 * accidental leaks from entities, repositories, or ad-hoc controller responses.
 *
 * Matching is exact and case-sensitive, so every secret-bearing field is listed
 * in BOTH spellings on purpose. Models are snake case (`turystack-modeling-pattern` ›
 * `TAB-5`) and a gate enforces it, but that gate reads schema and entity files
 * — it says nothing about an object a controller assembles by hand, and
 * `passwordHash` is what a person writing one from memory still types. This is
 * a denylist: an entry matching nothing costs one `Set` lookup, a missing one
 * leaks a secret. The asymmetry is the whole argument for keeping both.
 */
export const RESPONSE_BLACKLIST_FIELDS: readonly string[] = [
	'password',
	'passwordHash',
	'password_hash',
	'otpHash',
	'otp_hash',
	'refreshTokenHash',
	'refresh_token_hash',
	'token',
	'secret',
	'apiKey',
	'api_key',
]

const BLACKLIST_SET = new Set<string>(RESPONSE_BLACKLIST_FIELDS)

function isWalkableObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== 'object') {
		return false
	}
	const valueIsArray = Array.isArray(value)
	if (valueIsArray) {
		return false
	}
	if (value instanceof Date) {
		return false
	}
	if (value instanceof Buffer || value instanceof StreamableFile) {
		return false
	}
	if (value instanceof Map) {
		return false
	}
	if (value instanceof Set) {
		return false
	}
	if (value instanceof RegExp) {
		return false
	}
	return true
}

/** {@link RESPONSE_BLACKLIST_FIELDS} removed, at any depth, in a new tree. */
export function stripBlacklist(value: unknown): unknown {
	const valueIsArray = Array.isArray(value)

	if (valueIsArray) {
		return value.map(stripBlacklist)
	}

	const valueIsWalkable = isWalkableObject(value)

	if (valueIsWalkable) {
		const output: Record<string, unknown> = {}
		for (const key of Object.keys(value)) {
			const isBlacklisted = BLACKLIST_SET.has(key)
			if (isBlacklisted) {
				continue
			}
			output[key] = stripBlacklist(value[key])
		}
		return output
	}

	return value
}

/**
 * Global response interceptor that removes {@link RESPONSE_BLACKLIST_FIELDS}
 * from every response payload, recursing through nested objects and arrays.
 *
 * Runs BEFORE {@link ResponseFieldsTransform} so projection can never
 * reintroduce a blacklisted field.
 *
 * Does not mutate the original value; always returns a new object tree.
 * Leaves `Date`, `Buffer`, and non-plain objects untouched.
 */
@Injectable()
export class ResponseBlacklistTransform implements NestInterceptor {
	intercept(_: ExecutionContext, next: CallHandler): Observable<unknown> {
		return next.handle().pipe(map((data) => stripBlacklist(data)))
	}
}
