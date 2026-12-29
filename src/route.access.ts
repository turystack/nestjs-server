/**
 * Who may call a route, read from the decorators the guards of
 * `@turystack/nestjs-access` run by, so what a document publishes and what a
 * guard answers have one source. No Nest import: the architecture document
 * reads it too.
 */

/**
 * - `public`: no guard; a token is not even read.
 * - `session`: a session is required (`@Auth()`), no permission is. On an
 *   audience with a namespace it reads `@Public()` beside `@Auth()`.
 * - `permission`: a session holding a permission (`@ACL`).
 */
export type RouteAccess = 'permission' | 'public' | 'session'

/** `@turystack/nestjs-access`'s metadata keys (`ACL_KEY`, `PUBLIC_KEY`, `OPTIONAL_AUTH_KEY`, `ALLOW_REQUIRED_ACTIONS_KEY`). */
const ACL_KEY = 'access:acl'
const PUBLIC_KEY = 'access:public'
const OPTIONAL_AUTH_KEY = 'access:optional-auth'
const ALLOW_REQUIRED_ACTIONS_KEY = 'access:allow-required-actions'
/** Nest's `@UseGuards` metadata key. */
const GUARDS_KEY = '__guards__'

type ReflectWithMetadata = {
	getMetadata?: (key: unknown, target: unknown) => unknown
}

function metadata(key: string, target: unknown): unknown {
	const reflect = Reflect as unknown as ReflectWithMetadata
	if (typeof reflect.getMetadata !== 'function' || target === undefined) {
		return undefined
	}
	try {
		return reflect.getMetadata(key, target)
	} catch {
		return undefined
	}
}

/** What `@ACL` left on the handler, or on its class. */
export function aclOf(handler: unknown, owner: unknown): unknown {
	return metadata(ACL_KEY, handler) ?? metadata(ACL_KEY, owner)
}

/** Whether `@Public()` is on the handler or on its class. */
export function isDeclaredPublic(handler: unknown, owner: unknown): boolean {
	return (
		metadata(PUBLIC_KEY, handler) === true ||
		metadata(PUBLIC_KEY, owner) === true
	)
}

/** Whether `@OptionalAuth()` is on the handler or on its class: a visitor passes its guard. */
export function isOptionalAuth(handler: unknown, owner: unknown): boolean {
	return (
		metadata(OPTIONAL_AUTH_KEY, handler) === true ||
		metadata(OPTIONAL_AUTH_KEY, owner) === true
	)
}

/** Whether a guard named `AuthGuard` runs on the target. */
export function hasAuthGuard(target: unknown): boolean {
	const guards = metadata(GUARDS_KEY, target)
	return (
		Array.isArray(guards) &&
		guards.some(
			(guard) =>
				typeof guard === 'function' &&
				(
					guard as {
						name?: unknown
					}
				).name === 'AuthGuard',
		)
	)
}

/**
 * The access a handler's guards enforce. `@Public()` adds and removes no
 * guard, so it is not read: a public route is one no guard runs on, and one
 * with `@Public()` beside `@Auth()` still answers 401 without a session.
 */
export function accessOfHandler(handler: unknown, owner: unknown): RouteAccess {
	if (aclOf(handler, owner) !== undefined) {
		return 'permission'
	}

	return hasAuthGuard(handler) || hasAuthGuard(owner) ? 'session' : 'public'
}

function allowRequiredActionsOf(handler: unknown, owner: unknown) {
	return (metadata(ALLOW_REQUIRED_ACTIONS_KEY, handler) ??
		metadata(ALLOW_REQUIRED_ACTIONS_KEY, owner)) as
		| {
				kinds?: readonly string[]
		  }
		| undefined
}

/** The kinds `@AllowRequiredActions(...)` names, in order. */
export function allowedRequiredActionsOf(
	handler: unknown,
	owner: unknown,
): string[] {
	return [
		...(allowRequiredActionsOf(handler, owner)?.kinds ?? []),
	].sort()
}

/**
 * Whether the access guard may refuse the handler with a pending step
 * (`403 access.required_action`), given that the app resolves pending steps:
 * not on a public route, nor on one `@AllowRequiredActions()` frees whole.
 */
export function mayAnswerRequiredAction(
	handler: unknown,
	owner: unknown,
): boolean {
	const allowed = allowRequiredActionsOf(handler, owner)
	const freed = allowed !== undefined && (allowed.kinds ?? []).length === 0

	return (
		!freed &&
		!isDeclaredPublic(handler, owner) &&
		accessOfHandler(handler, owner) !== 'public'
	)
}
