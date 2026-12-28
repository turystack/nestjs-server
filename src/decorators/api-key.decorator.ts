import { createHash, timingSafeEqual } from 'node:crypto'

import {
	applyDecorators,
	type CanActivate,
	type ExecutionContext,
	Inject,
	Injectable,
	type InjectionToken,
	mixin,
	type Type,
	UnauthorizedException,
	UseGuards,
} from '@nestjs/common'
import { ApiHeader } from '@nestjs/swagger'

/** The header an API key travels in. */
export const API_KEY_HEADER = 'x-api-key'

/** The stable code of a request refused for its API key (401). */
export const API_KEY_UNAUTHORIZED_CODE = 'api_key.unauthorized'

/**
 * Compares two keys in constant time. Both sides are digested first, so the
 * comparison takes as long for a key of the wrong length as for one of the
 * right length — the length is not leaked either.
 */
export function apiKeyMatches(
	expected: string,
	received: string | undefined,
): boolean {
	if (expected === '' || received === undefined) {
		return false
	}

	const expectedDigest = createHash('sha256').update(expected).digest()
	const receivedDigest = createHash('sha256').update(received).digest()

	return timingSafeEqual(expectedDigest, receivedDigest)
}

function headerOf(request: {
	headers: Record<string, string | string[] | undefined>
}): string | undefined {
	const value = request.headers[API_KEY_HEADER]

	return Array.isArray(value) ? value[0] : value
}

function createApiKeyGuard(keyToken: InjectionToken): Type<CanActivate> {
	@Injectable()
	class ApiKeyGuard implements CanActivate {
		constructor(
			@Inject(keyToken)
			private readonly apiKey: string,
		) {}

		canActivate(context: ExecutionContext): boolean {
			const request = context.switchToHttp().getRequest()
			const matches = apiKeyMatches(this.apiKey, headerOf(request))

			if (!matches) {
				throw new UnauthorizedException({
					code: API_KEY_UNAUTHORIZED_CODE,
					message: 'Unauthorized.',
				})
			}

			return true
		}
	}

	return mixin(ApiKeyGuard)
}

/**
 * Authenticates a controller (or one route) by a shared API key instead of a
 * person's token: the request carries `x-api-key`, compared in constant time
 * with the string `keyToken` resolves to. A missing or different key answers
 * `401 api_key.unauthorized` before the handler runs.
 *
 * The key is a provider, never a literal: the module that owns the surface
 * reads it from the configuration and provides it under `keyToken`. An empty
 * key refuses every request, so a surface whose key was never set is closed.
 *
 * @example
 * ```ts
 * @ApiKeyAuth(TEST_API_KEY)
 * @Controller({ prefix: 'test', path: 'runs', tag: 'Test runs' })
 * export class TestRunController {}
 * ```
 */
export function ApiKeyAuth(keyToken: InjectionToken) {
	return applyDecorators(
		UseGuards(createApiKeyGuard(keyToken)),
		ApiHeader({
			description: 'The API key of this surface',
			name: API_KEY_HEADER,
			required: true,
		}),
	)
}
