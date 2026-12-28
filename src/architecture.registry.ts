/**
 * What `defineRoute`, `defineContract`, `@Route` and `@Controller` leave for
 * the architecture document. Plain records, no Nest import: the contract
 * entry point (`/contract`) loads without Nest. `@turystack/nestjs-server/architecture`
 * turns them into data when it is asked — the access metadata (`@ACL`,
 * `@Public()`) is applied after `@Route` and is read then, not here.
 *
 * On `globalThis` under a `Symbol.for` key: the collector may import a
 * second copy of this package, and it must read what the app's copy wrote.
 */

/** A route as `defineRoute` declares it. */
export type ServerArchitectureContractRoute = {
	audience: string
	method: string
	operationId: string
	path: string
	summary: string
	tag: string
	version: number
}

/** A handler as `@Route` decorates it. */
export type ServerArchitectureHandler = {
	/** The method itself: the access decorators' metadata is read off it. */
	handler: unknown
	method: string
	/** The class's prototype: the controller is found from it. */
	owner: object
	path?: string
	propertyKey: string
	summary: string
	version: number
}

export type ServerArchitectureController = {
	path?: string
	prefix?: string
}

export type ServerArchitectureRegistry = {
	contract?: {
		audiences: string[]
		title: string
	}
	controllers: Map<unknown, ServerArchitectureController>
	/** By the decorated method: one entry per handler. */
	handlers: Map<unknown, ServerArchitectureHandler>
	routes: Map<string, ServerArchitectureContractRoute>
}

const REGISTRY = Symbol.for('@turystack/nestjs-server:architecture')

export function serverArchitectureRegistry(): ServerArchitectureRegistry {
	const scope = globalThis as Record<
		symbol,
		ServerArchitectureRegistry | undefined
	>
	scope[REGISTRY] ??= {
		controllers: new Map(),
		handlers: new Map(),
		routes: new Map(),
	}
	return scope[REGISTRY]
}

/** The operation a route is: `GET /v1/console/roles` — unique in a contract. */
export function operationOf(route: {
	audience: string
	method: string
	path: string
	version: number
}): string {
	return `${route.method} /v${route.version}/${route.audience}/${route.path}`
}

/** Records a `defineRoute`. Never throws. */
export function recordContractRoute(route: {
	audience: string
	method: string
	operationId: string
	path: string
	summary: string
	tag: string
	version?: number
}): void {
	try {
		const recorded = {
			audience: route.audience,
			method: route.method,
			operationId: route.operationId,
			path: route.path,
			summary: route.summary,
			tag: route.tag,
			version: route.version ?? 1,
		}
		serverArchitectureRegistry().routes.set(operationOf(recorded), recorded)
	} catch {
		// The route is still returned; only the summary is lost.
	}
}

/** Records a `defineContract`. Never throws. */
export function recordContract(contract: {
	audiences?: readonly string[]
	title: string
}): void {
	try {
		serverArchitectureRegistry().contract = {
			audiences: [
				...(contract.audiences ?? []),
			],
			title: contract.title,
		}
	} catch {
		// As above.
	}
}

/** Records a `@Route` handler. Never throws. */
export function recordRouteHandler(handler: {
	handler: unknown
	method: string
	owner: object
	path?: string
	propertyKey: string | symbol
	summary: string
	version?: number
}): void {
	try {
		const propertyKey = String(handler.propertyKey)
		serverArchitectureRegistry().handlers.set(handler.handler ?? handler, {
			handler: handler.handler,
			method: handler.method,
			owner: handler.owner,
			propertyKey,
			summary: handler.summary,
			version: handler.version ?? 1,
			...(handler.path !== undefined && {
				path: handler.path,
			}),
		})
	} catch {
		// As above.
	}
}

/** Records a `@Controller`. Never throws. */
export function recordController(
	target: unknown,
	controller: ServerArchitectureController,
): void {
	try {
		serverArchitectureRegistry().controllers.set(target, {
			...(controller.path !== undefined && {
				path: controller.path,
			}),
			...(controller.prefix !== undefined && {
				prefix: controller.prefix,
			}),
		})
	} catch {
		// As above.
	}
}
