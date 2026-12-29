import type { INestApplication, Type } from '@nestjs/common'
import { ModulesContainer } from '@nestjs/core'
import { ApiExtension, type OpenAPIObject } from '@nestjs/swagger'

import {
	accessOfHandler,
	aclOf,
	allowedRequiredActionsOf,
	isOptionalAuth,
	mayAnswerRequiredAction,
	type RouteAccess,
} from '@/route.access.js'

import {
	ACCESS_EXTENSION,
	ACCESS_REFUSALS,
	BEARER_SECURITY,
	ERROR_DESCRIPTIONS,
	EXCEPTION_SCHEMA_REF,
	OPTIONAL_ACCESS,
	OPTIONAL_BEARER_SECURITY,
	REQUIRED_ACTION_CODE,
	REQUIRED_ACTIONS_EXTENSION,
} from '@/openapi/openapi.errors.js'

// Nest's own metadata keys: its constants are no exported subpath under
// nodenext resolution.
const PATH_METADATA = 'path'
const METHOD_METADATA = 'method'
const VERSION_METADATA = '__version__'
/** Where the document says which handler an operation is, until it is read. */
const HANDLER_EXTENSION = 'x-turystack-handler'

/** `AccessModule`'s token for its options, by its description. */
const ACCESS_OPTIONS = 'ACCESS_OPTIONS'
/** `AccessModule`'s token for the resolver of pending steps, by its description. */
const REQUIRED_ACTIONS_RESOLVER = 'ACCESS_REQUIRED_ACTIONS_RESOLVER'

/** The field of a body `AccessModule`'s guard checks against the session. */
const WORKSPACE_FIELD = 'workspace_id'
/** A schema that refers to itself ends here. */
const MAX_SCHEMA_DEPTH = 5

type Refusal = {
	code: string
	message: string
	statusCode: number
}

type Operation = {
	responses?: Record<string, unknown>
	security?: unknown
} & Record<string, unknown>

type Served = {
	access: RouteAccess
	/** Whether a visitor enters too. */
	isOptional?: boolean
	/** The pending step may refuse it: by any kind, or by any but these. */
	pendingStep?: 'any' | string[]
	refusals: Refusal[]
	/** What it answers besides, when its body names a workspace. */
	workspaceRefusals: Refusal[]
	/** The paths this controller serves the handler at, without a module's prefix. */
	shapes: string[]
}

/** What `AccessModule` was registered with, read from the container. */
type AccessSetup = {
	errors: {
		organizationRequiredError?: () => Error
		organizationWideRequiredError?: () => Error
		workspaceOutOfScopeError?: () => Error
	}
	resolvesRequiredActions: boolean
}

/** A Nest path as the document spells it, parameters unnamed: `:role_id\\:archive` → `{}:archive`. */
function servedShape(path: string): string {
	return path
		.split('\\:')
		.map((part) => part.replace(/:[A-Za-z0-9_]+/gu, '{}'))
		.join(':')
		.replace(/\/{2,}/gu, '/')
		.replace(/(.)\/$/u, '$1')
}

/** A path of the document, its parameters unnamed. */
function documentedShape(path: string): string {
	return path.replaceAll('\\:', ':').replace(/\{[^}]*\}/gu, '{}')
}

function listOf(value: unknown): unknown[] {
	return Array.isArray(value)
		? value
		: [
				value,
			]
}

/** Each route method of a class, its own and those it inherits, once by name. */
function handlersOf(metatype: Type): object[] {
	const handlers = new Map<string, object>()

	for (
		let prototype = metatype.prototype as object | null;
		prototype && prototype !== Object.prototype;
		prototype = Object.getPrototypeOf(prototype) as object | null
	) {
		for (const name of Object.getOwnPropertyNames(prototype)) {
			const handler = Object.getOwnPropertyDescriptor(prototype, name)?.value
			const isRoute =
				typeof handler === 'function' &&
				Reflect.getMetadata(METHOD_METADATA, handler) !== undefined

			if (name !== 'constructor' && isRoute && !handlers.has(name)) {
				handlers.set(name, handler as object)
			}
		}
	}

	return [
		...handlers.values(),
	]
}

/** The value of the provider whose symbol reads `description`, when one is registered. */
function providedBy(app: INestApplication, description: string): unknown {
	for (const module of app.get(ModulesContainer).values()) {
		for (const [token, provider] of module.providers) {
			const isIt =
				typeof token === 'symbol' &&
				token.description === description &&
				Boolean(provider.instance)

			if (isIt) {
				return provider.instance
			}
		}
	}

	return undefined
}

/** The refusal a project's own error answers with, as its class builds it. */
function refusalOf(build: (() => Error) | undefined): Refusal[] {
	const error = build?.() as
		| {
				code?: unknown
				message: string
				statusCode?: unknown
		  }
		| undefined

	return typeof error?.code === 'string' && typeof error.statusCode === 'number'
		? [
				{
					code: error.code,
					message: error.message,
					statusCode: error.statusCode,
				},
			]
		: []
}

/** What the guards of a handler may answer, by the decorators they run by. */
function refusalsOf(
	handler: object,
	owner: Type,
	{ errors, resolvesRequiredActions }: AccessSetup,
): Omit<Served, 'shapes'> {
	const access = accessOfHandler(handler, owner)

	if (access === 'public') {
		return {
			access,
			refusals: [],
			workspaceRefusals: [],
		}
	}

	const acl = aclOf(handler, owner) as
		| {
				organizationWide?: boolean
				requireOrganization?: boolean
		  }
		| undefined
	const isHeld =
		resolvesRequiredActions && mayAnswerRequiredAction(handler, owner)
	const freed = allowedRequiredActionsOf(handler, owner)

	return {
		access,
		isOptional: isOptionalAuth(handler, owner),
		...(isHeld
			? {
					pendingStep: freed.length > 0 ? freed : 'any',
				}
			: {}),
		refusals: [
			...ACCESS_REFUSALS[access],
			...(acl?.requireOrganization
				? refusalOf(errors.organizationRequiredError)
				: []),
			...(acl?.organizationWide
				? refusalOf(errors.organizationWideRequiredError)
				: []),
			...(isHeld
				? [
						{
							code: REQUIRED_ACTION_CODE,
							message: 'A pending step blocks this action.',
							statusCode: 403,
						},
					]
				: []),
		],
		workspaceRefusals: acl ? refusalOf(errors.workspaceOutOfScopeError) : [],
	}
}

/** What a `$ref` of the document points at; anything else, as it is. */
function resolved(document: OpenAPIObject, value: unknown): unknown {
	const reference = (
		value as
			| {
					$ref?: unknown
			  }
			| undefined
	)?.$ref

	return typeof reference === 'string'
		? reference
				.replace(/^#\//u, '')
				.split('/')
				.reduce<unknown>(
					(node, key) => (node as Record<string, unknown> | undefined)?.[key],
					document,
				)
		: value
}

/** Whether a body's schema has the field at its top, through refs and unions. */
function schemaNames(
	document: OpenAPIObject,
	value: unknown,
	field: string,
	depth = 0,
): boolean {
	const schema = resolved(document, value) as
		| {
				allOf?: unknown[]
				anyOf?: unknown[]
				oneOf?: unknown[]
				properties?: Record<string, unknown>
		  }
		| undefined

	if (!schema || depth > MAX_SCHEMA_DEPTH) {
		return false
	}

	return (
		field in (schema.properties ?? {}) ||
		[
			...(schema.allOf ?? []),
			...(schema.anyOf ?? []),
			...(schema.oneOf ?? []),
		].some((part) => schemaNames(document, part, field, depth + 1))
	)
}

/** Whether the guard finds a workspace to check in the operation's body. */
function namesWorkspace(document: OpenAPIObject, operation: Operation) {
	const body = resolved(document, operation.requestBody) as
		| {
				content?: Record<
					string,
					{
						schema?: unknown
					}
				>
		  }
		| undefined

	return Object.values(body?.content ?? {}).some(({ schema }) =>
		schemaNames(document, schema, WORKSPACE_FIELD),
	)
}

/** The id each handler is tagged with, one for the life of the process. */
const handlerIds = new WeakMap<object, string>()
let lastHandlerId = 0

/**
 * Tags a handler with its id, which the document then carries on every
 * operation of it: the operation is told from the handler itself, whatever its
 * path reads — a wildcard, an optional segment, a module's prefix.
 */
function tagged(handler: object, owner: Type): string {
	const known = handlerIds.get(handler)

	if (known !== undefined) {
		return known
	}

	lastHandlerId += 1

	const id = `handler-${lastHandlerId}`

	handlerIds.set(handler, id)
	ApiExtension(HANDLER_EXTENSION, id)(owner.prototype as object, id, {
		value: handler,
	})

	return id
}

/** What every handler answers, by its id: one entry per controller serving it. */
function servedHandlers(
	app: INestApplication,
	globalPrefix: string,
): Map<string, Served[]> {
	const options = providedBy(app, ACCESS_OPTIONS)
	const served = new Map<string, Served[]>()

	// Without AccessModule no guard of it runs, whatever a class is named.
	if (!options) {
		return served
	}

	const setup: AccessSetup = {
		errors: options as AccessSetup['errors'],
		resolvesRequiredActions:
			providedBy(app, REQUIRED_ACTIONS_RESOLVER) !== undefined,
	}

	for (const module of app.get(ModulesContainer).values()) {
		for (const { metatype } of module.controllers.values()) {
			if (!metatype) {
				continue
			}

			const owner = metatype as Type

			for (const handler of handlersOf(owner)) {
				const id = tagged(handler, owner)
				const versions = listOf(
					Reflect.getMetadata(VERSION_METADATA, handler) ??
						Reflect.getMetadata(VERSION_METADATA, owner),
				)

				served.set(id, [
					...(served.get(id) ?? []),
					{
						...refusalsOf(handler, owner, setup),
						shapes: listOf(Reflect.getMetadata(PATH_METADATA, owner)).flatMap(
							(base) =>
								listOf(Reflect.getMetadata(PATH_METADATA, handler)).flatMap(
									(own) =>
										versions.map((version) => {
											const segment =
												typeof version === 'string' ? `v${version}` : ''

											return servedShape(
												`/${globalPrefix}/${segment}/${base ?? ''}/${own ?? ''}`,
											)
										}),
								),
						),
					},
				])
			}
		}
	}

	return served
}

/** Adds a refusal to the responses, beside whatever that status already says. */
function withRefusal(
	responses: Record<string, unknown>,
	{ code, message, statusCode }: Refusal,
): Record<string, unknown> {
	const declared = responses[statusCode] as
		| {
				content?: Record<
					string,
					{
						example?: {
							code?: string
						}
						examples?: Record<
							string,
							{
								summary?: string
							}
						>
					}
				>
		  }
		| undefined
	const media = declared?.content?.['application/json']
	// `example` and `examples` exclude each other: a lone one joins the list.
	const { example: lone, ...rest } = media ?? {}
	const examples = {
		...(lone
			? {
					[`${statusCode}-${lone.code ?? 'own'}`]: {
						summary: lone.code ?? 'own',
						value: lone,
					},
				}
			: {}),
		...media?.examples,
	}
	const isListed = Object.values(examples).some(
		(example) => example.summary === code,
	)

	if (isListed && !lone) {
		return responses
	}

	return {
		...responses,
		[statusCode]: {
			description: ERROR_DESCRIPTIONS[statusCode] ?? 'Error',
			...declared,
			content: {
				'application/json': {
					schema: EXCEPTION_SCHEMA_REF,
					...rest,
					examples: {
						...(isListed
							? {}
							: {
									[`${statusCode}-${code}`]: {
										summary: code,
										value: {
											code,
											message,
											status_code: statusCode,
										},
									},
								}),
						...examples,
					},
				},
			},
		},
	}
}

/**
 * The document with what each route's guards answer, read from the
 * decorators they run by: `security` and the 401 on a route that requires a
 * session, the 403 on one that requires a permission — the project's own code
 * for a missing organization, or for a workspace its body names, included —, and the pending-step 403 where the
 * access guard may answer it. A route under `@OptionalAuth()` keeps them, for a
 * credential that is sent is always checked, and its `security` admits none. A
 * public route gets none. What a route declares
 * for itself under those statuses stays beside them. `x-access` and
 * `x-required-actions` state the access, for `diffContract` to compare.
 *
 * It creates the document itself: each handler is tagged first, so an
 * operation is told from the handler that serves it and never from its path.
 */
export function withRouteAccess(
	app: INestApplication,
	globalPrefix: string,
	createDocument: () => OpenAPIObject,
): OpenAPIObject {
	const served = servedHandlers(app, globalPrefix)
	const document = createDocument()

	for (const [path, item] of Object.entries(document.paths)) {
		for (const value of Object.values(item)) {
			const operation = value as unknown as Operation | undefined
			const id = operation?.[HANDLER_EXTENSION]

			if (!operation || typeof id !== 'string') {
				continue
			}

			delete operation[HANDLER_EXTENSION]

			// A handler two controllers inherit answers by each one's class.
			const owners = served.get(id) ?? []
			const route =
				owners.find(({ shapes }) => shapes.includes(documentedShape(path))) ??
				owners[0]

			if (!route) {
				continue
			}

			operation[ACCESS_EXTENSION] = route.isOptional
				? OPTIONAL_ACCESS
				: route.access

			if (route.access === 'public') {
				continue
			}

			if (route.pendingStep) {
				operation[REQUIRED_ACTIONS_EXTENSION] = route.pendingStep
			}

			operation.security = route.isOptional
				? OPTIONAL_BEARER_SECURITY
				: BEARER_SECURITY
			operation.responses = [
				...route.refusals,
				...(namesWorkspace(document, operation) ? route.workspaceRefusals : []),
			].reduceRight(withRefusal, operation.responses ?? {})
		}
	}

	return document
}
