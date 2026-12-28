import {
	operationOf,
	type ServerArchitectureContractRoute,
	type ServerArchitectureHandler,
	serverArchitectureRegistry,
} from '@/architecture.registry.js'
import { accessOfHandler, aclOf, isDeclaredPublic } from '@/route.access.js'

/**
 * The routes the app declares, as plain data for the project's architecture
 * document: per operation its audience, its permission and whether it is
 * public. A summary — each audience's OpenAPI document stays the detail, and
 * `meta.openapi` names the documents it refers to.
 *
 * Two declarations feed it: `defineRoute` (the contract beside each
 * controller) and `@Route` on the controller's method, whose `@ACL` and
 * `@Public()` (from `@turystack/nestjs-access`, read by their metadata keys)
 * give the permission. They are joined by the operation —
 * `GET /v1/console/roles`. Only what the app imports when it boots is
 * recorded — a route no module imports stays out. `defineContract` is
 * usually imported only by the OpenAPI and Design scripts; when it runs,
 * its title and declared audiences go into `meta`.
 */

/** Where the collector runs: the app's folder and the repository root. */
export type ArchitectureContext = {
	appDir?: string
	root?: string
}

export type ArchitectureItem = {
	id: string
} & Record<string, unknown>

export type ArchitectureSection = {
	section: string
	source: string
	version: 1
	items: ArchitectureItem[]
	meta?: Record<string, unknown>
}

/** One operation of one audience. */
export type ServerArchitectureRoute = {
	/** The operation: `GET /v1/console/roles` — unique in a contract. */
	id: string
	/** `@ACL`, `@Public()` or an auth guard on it; `null` without a `@Route`. */
	authenticated: boolean | null
	audience: string
	/** Declared by `defineRoute` (the contract). */
	contract: boolean
	/** `<Controller>.<method>`, when a `@Route` serves it. */
	handler?: string
	method: string
	/** The contract's operationId; the method's name without a contract. */
	operationId: string
	/** As the browser calls it after the audience, `{name}` for a parameter. */
	path: string
	/** What `@ACL` requires; empty when none. */
	permissions: string[]
	/** `@Public()`; `null` without a `@Route`. */
	public: boolean | null
	/** Served by a `@Route` of an imported controller. */
	served: boolean
	summary: string
	tag?: string
	version: number
}

const SOURCE = '@turystack/nestjs-server'

/** `invitations/:invitation_id::revoke` → `invitations/{invitation_id}:revoke`. */
export function contractPathOf(path: string): string {
	return path
		.split('::')
		.map((part) => part.replace(/:([A-Za-z0-9_]+)/g, '{$1}'))
		.join(':')
}

function permissionOf(value: unknown): string[] {
	const permission = (
		value as
			| {
					permission?: unknown
			  }
			| undefined
	)?.permission
	const list = Array.isArray(permission)
		? permission
		: [
				permission,
			]
	return list.filter((item): item is string => typeof item === 'string')
}

function servedRoute(
	handler: ServerArchitectureHandler,
): Omit<ServerArchitectureRoute, 'id'> | undefined {
	const owner = (
		handler.owner as {
			constructor?: {
				name?: string
			}
		}
	).constructor
	const controller = serverArchitectureRegistry().controllers.get(owner)
	if (!controller) {
		// A @Route on a class without our @Controller: no audience to put it in.
		return undefined
	}
	const pathSegments = (controller.path ?? '').split('/').filter(Boolean)
	const audience = controller.prefix ?? pathSegments.shift() ?? ''
	const path = [
		...pathSegments,
		...(handler.path ?? '').split('/').filter(Boolean),
	].join('/')
	return {
		audience,
		authenticated: accessOfHandler(handler.handler, owner) !== 'public',
		contract: false,
		handler: `${owner?.name || 'Anonymous'}.${handler.propertyKey}`,
		method: handler.method,
		operationId: handler.propertyKey,
		path: contractPathOf(path),
		permissions: permissionOf(aclOf(handler.handler, owner)),
		public: isDeclaredPublic(handler.handler, owner),
		served: true,
		summary: handler.summary,
		version: handler.version,
	}
}

function contractRoute(
	route: ServerArchitectureContractRoute,
): Omit<ServerArchitectureRoute, 'id'> {
	return {
		audience: route.audience,
		authenticated: null,
		contract: true,
		method: route.method,
		operationId: route.operationId,
		path: route.path,
		permissions: [],
		public: null,
		served: false,
		summary: route.summary,
		tag: route.tag,
		version: route.version,
	}
}

/** Every recorded operation: the contract's, joined with the handler serving it. */
export function describeRoutes(): ServerArchitectureRoute[] {
	const registry = serverArchitectureRegistry()
	const routes = new Map<string, ServerArchitectureRoute>()
	for (const route of registry.routes.values()) {
		const id = operationOf(route)
		routes.set(id, {
			id,
			...contractRoute(route),
		})
	}
	for (const handler of registry.handlers.values()) {
		const served = servedRoute(handler)
		if (!served) {
			continue
		}
		const id = operationOf(served)
		const declared = routes.get(id)
		routes.set(
			id,
			declared
				? {
						...declared,
						authenticated: served.authenticated,
						handler: served.handler,
						permissions: served.permissions,
						public: served.public,
						served: true,
					}
				: {
						id,
						...served,
					},
		)
	}
	return [
		...routes.values(),
	].sort((left, right) => left.id.localeCompare(right.id))
}

/** The `routes` section, with the OpenAPI documents (one per audience) in `meta`. */
export function describeArchitecture(
	_context: ArchitectureContext = {},
): ArchitectureSection[] {
	const items = describeRoutes()
	const contract = serverArchitectureRegistry().contract
	if (items.length === 0) {
		return []
	}
	const audiences = [
		...new Set([
			...items.map((route) => route.audience),
			...(contract?.audiences ?? []),
		]),
	].sort()
	return [
		{
			items,
			meta: {
				openapi: Object.fromEntries(
					audiences.map((audience) => [
						audience,
						{
							document: audience,
							versions: [
								...new Set(
									items
										.filter((route) => route.audience === audience)
										.map((route) => route.version),
								),
							].sort((left, right) => left - right),
						},
					]),
				),
				...(contract && {
					contract: {
						audiences: [
							...contract.audiences,
						],
						title: contract.title,
					},
				}),
			},
			section: 'routes',
			source: SOURCE,
			version: 1,
		},
	]
}

/** Alias of {@link describeArchitecture}. */
export const describeServerArchitecture = describeArchitecture

/** Empties the registry — for tests. */
export function clearServerArchitecture(): void {
	const registry = serverArchitectureRegistry()
	registry.routes.clear()
	registry.handlers.clear()
	registry.controllers.clear()
	delete registry.contract
}
