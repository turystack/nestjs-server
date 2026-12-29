import type { z } from 'zod'

import { exceptionInstanceOf } from '@/contract/contract.mocks.js'
import type {
	Contract,
	ContractDocument,
	ContractRequiredActions,
	ContractRoute,
} from '@/contract/contract.types.js'
import {
	ACCESS_EXTENSION,
	ACCESS_REFUSALS,
	BEARER_SCHEME,
	BEARER_SCHEME_NAME,
	BEARER_SECURITY,
	ERROR_DESCRIPTIONS,
	EXCEPTION_SCHEMA,
	EXCEPTION_SCHEMA_NAME,
	EXCEPTION_SCHEMA_REF,
	OPTIONAL_ACCESS,
	OPTIONAL_BEARER_SECURITY,
	REQUIRED_ACTION_CODE,
	REQUIRED_ACTION_EXCEPTION_SCHEMA_NAME,
	REQUIRED_ACTIONS_EXTENSION,
	RETRY_AFTER_EXCEPTION_SCHEMA,
	RETRY_AFTER_EXCEPTION_SCHEMA_NAME,
	requiredActionExceptionSchema,
} from '@/openapi/openapi.errors.js'
import { withLocaleHeader } from '@/openapi/openapi.locale.js'
import type { SchemaObject } from '@/openapi/openapi.types.js'
import {
	dereference,
	OPENAPI_VERSION,
	queryParametersOf,
	type SchemaComponents,
	toInlineJsonSchema,
	toJsonSchema,
} from '@/openapi/openapi.utils.js'
import { VALIDATION_EXCEPTION_CODE } from '@/transforms/zod.transform.js'

type JsonObject = Record<string, unknown>

function queryParameters(
	query: z.ZodType,
	components: SchemaComponents,
): JsonObject[] {
	return queryParametersOf(
		dereference(toJsonSchema(query, 'input', components), components),
	).map((parameter) => ({
		in: 'query',
		...parameter,
	}))
}

function headerParameters(
	route: ContractRoute,
	components: SchemaComponents,
): JsonObject[] {
	return Object.entries(route.headers?.shape ?? {}).map(([name, schema]) => ({
		in: 'header',
		name,
		required: !(schema as z.ZodType).isOptional(),
		schema: toJsonSchema(schema as z.ZodType, 'input', components),
	}))
}

function pathParameters(
	route: ContractRoute,
	components: SchemaComponents,
): JsonObject[] {
	return Object.entries(route.pathParameters?.shape ?? {}).map(
		([name, schema]) => ({
			in: 'path',
			name,
			required: true,
			schema: toJsonSchema(schema as z.ZodType, 'input', components),
		}),
	)
}

/**
 * The codes a route can fail with, by status: the 400 every route answers when
 * its request does not fit (`validation.invalid_payload`, as the server's
 * `@Route` documents it), what the access guards answer by who may call it
 * (`access.unauthorized`, `access.forbidden`), and each class of `exceptions`. A class is built
 * once to read its status, as `@Route` reads it.
 */
export function declaredFailures(route: ContractRoute): Map<number, string[]> {
	const byStatus = new Map<number, string[]>([
		[
			400,
			[
				VALIDATION_EXCEPTION_CODE,
			],
		],
	])

	for (const { code, statusCode } of ACCESS_REFUSALS[
		route.access ?? 'public'
	]) {
		byStatus.set(statusCode, [
			code,
		])
	}

	for (const ExceptionClass of route.exceptions ?? []) {
		const { statusCode } = exceptionInstanceOf(ExceptionClass)
		const codes = byStatus.get(statusCode) ?? []
		const isListed = codes.includes(ExceptionClass.code)

		if (!isListed) {
			byStatus.set(statusCode, [
				...codes,
				ExceptionClass.code,
			])
		}
	}

	return byStatus
}

/** The kinds a list of pending steps can hold, read off its JSON Schema. */
function requiredActionKindsOf(
	schema: z.ZodType,
	components: SchemaComponents,
): string[] {
	const list = dereference(toInlineJsonSchema(schema), components)
	const item = (list.items ?? {}) as SchemaObject
	const variants = [
		...(item.oneOf ?? []),
		...(item.anyOf ?? []),
	] as SchemaObject[]

	return (
		variants.length > 0
			? variants
			: [
					item,
				]
	).flatMap((variant) => {
		const kind = variant.properties?.kind as
			| (SchemaObject & {
					const?: unknown
			  })
			| undefined
		const values = [
			...(kind?.enum ?? []),
			...(kind?.const === undefined
				? []
				: [
						kind.const,
					]),
		]

		return values.filter((value): value is string => typeof value === 'string')
	})
}

/** Whether the access guard asks the route for its pending steps. */
function isHeldByPendingStep(
	route: ContractRoute,
	requiredActions: ContractRequiredActions | undefined,
): boolean {
	return (
		(requiredActions?.audiences.includes(route.audience) ?? false) &&
		// `@Public()`, alone or beside `@Auth()`: the guard asks for no step.
		(route.access ?? 'permission') === 'permission' &&
		route.allowRequiredActions !== true
	)
}

/**
 * Whether the route answers `403 access.required_action`: its audience is one
 * the contract's pending steps block, and it does not run while every kind is
 * pending (`allowRequiredActions`). A route that declares the refusal in
 * `exceptions` answers it too.
 */
function answersRequiredAction(
	route: ContractRoute,
	requiredActions: ContractRequiredActions | undefined,
	components: SchemaComponents,
): boolean {
	const declared = (route.exceptions ?? []).some(
		(ExceptionClass) => ExceptionClass.code === REQUIRED_ACTION_CODE,
	)

	if (declared) {
		return true
	}

	if (!isHeldByPendingStep(route, requiredActions)) {
		return false
	}

	const allowed = Array.isArray(route.allowRequiredActions)
		? (route.allowRequiredActions as readonly string[])
		: []
	const kinds = requiredActionKindsOf(
		(requiredActions as ContractRequiredActions).schema,
		components,
	)

	return kinds.length === 0 || kinds.some((kind) => !allowed.includes(kind))
}

/** `Exception`, or a named refusal, narrowed to the codes it carries. */
function narrowed(reference: string, codes: string[]): JsonObject {
	return {
		allOf: [
			{
				$ref: reference,
			},
			{
				properties: {
					code: {
						enum: codes,
						type: 'string',
					},
				},
				required: [
					'code',
				],
			},
		],
	}
}

/**
 * Each error status as `Exception` narrowed to the codes it carries, so a
 * generated client types a 409 as `Exception & { code: 'iam.role_in_use' }`.
 * Two refusals carry more than `Exception` and are named models of their own:
 * every 429 is `RetryAfterException` (`retry_after`, `retry_at` — `ERR-L2`),
 * and `403 access.required_action` is `RequiredActionException`, its
 * `required_actions` the contract's list of pending steps (`CTL-18`).
 */
function errorResponses(
	route: ContractRoute,
	components: SchemaComponents,
	requiredActions?: ContractRequiredActions,
): JsonObject {
	const failures = declaredFailures(route)
	const blockedByStep = answersRequiredAction(
		route,
		requiredActions,
		components,
	)

	if (blockedByStep) {
		const forbidden = failures.get(403) ?? []

		if (!forbidden.includes(REQUIRED_ACTION_CODE)) {
			failures.set(403, [
				...forbidden,
				REQUIRED_ACTION_CODE,
			])
		}

		const list = requiredActions
			? toJsonSchema(requiredActions.schema, 'output', components)
			: undefined

		components.set(
			REQUIRED_ACTION_EXCEPTION_SCHEMA_NAME,
			requiredActionExceptionSchema(
				list as Record<string, unknown> | undefined,
			) as SchemaObject,
		)
	}

	const statuses = [
		...failures,
	].sort(([left], [right]) => left - right)

	return Object.fromEntries(
		statuses.map(([status, codes]) => {
			let schema: JsonObject

			if (status === 429) {
				components.set(
					RETRY_AFTER_EXCEPTION_SCHEMA_NAME,
					RETRY_AFTER_EXCEPTION_SCHEMA as unknown as SchemaObject,
				)
				schema = narrowed(
					`#/components/schemas/${RETRY_AFTER_EXCEPTION_SCHEMA_NAME}`,
					codes,
				)
			} else if (status === 403 && codes.includes(REQUIRED_ACTION_CODE)) {
				const others = codes.filter((code) => code !== REQUIRED_ACTION_CODE)
				const pending = {
					$ref: `#/components/schemas/${REQUIRED_ACTION_EXCEPTION_SCHEMA_NAME}`,
				}

				schema =
					others.length === 0
						? pending
						: {
								oneOf: [
									narrowed(EXCEPTION_SCHEMA_REF.$ref, others),
									pending,
								],
							}
			} else {
				schema = narrowed(EXCEPTION_SCHEMA_REF.$ref, codes)
			}

			return [
				status,
				{
					content: {
						'application/json': {
							schema,
						},
					},
					description: ERROR_DESCRIPTIONS[status] ?? 'Error',
				},
			]
		}),
	)
}

/** The properties of an object schema, or of one of its `oneOf`/`anyOf` branches. */
function propertiesOf(schema: SchemaObject | undefined): string[] {
	if (!schema) {
		return []
	}

	const branches = [
		...(schema.oneOf ?? []),
		...(schema.anyOf ?? []),
		...(schema.allOf ?? []),
	] as SchemaObject[]

	return [
		...Object.keys(schema.properties ?? {}),
		...branches.flatMap(propertiesOf),
	]
}

/**
 * How a list pages by cursor, for a client that walks it (a native infinite
 * query): the query takes `next_cursor` — the pagination group of
 * `@turystack/query-dsl`, `PaginationSchema` or `CursorPaginationSchema` — and
 * the response is the page envelope, items in `data`, the next cursor in
 * `meta.next_cursor`. A list paged by number only has no cursor to follow.
 */
function paginationOf(route: ContractRoute): JsonObject | undefined {
	if (!route.query || !route.response) {
		return undefined
	}

	const takesCursor = queryParametersOf(
		toInlineJsonSchema(route.query, 'input'),
	).some((parameter) => parameter.name === 'next_cursor')

	if (!takesCursor) {
		return undefined
	}

	const response = toInlineJsonSchema(route.response)
	const items = response.properties?.data as SchemaObject | undefined
	const meta = response.properties?.meta as SchemaObject | undefined
	const isPage =
		items?.type === 'array' && propertiesOf(meta).includes('next_cursor')

	return isPage
		? {
				cursor: 'next_cursor',
				items: 'data',
				mode: 'cursor',
			}
		: undefined
}

/**
 * The `operationId` an operation is published under: the one the route
 * declares (`revokeInvitation`), with the version appended above 1
 * (`revokeInvitationV2`), so two versions of one route keep two ids.
 */
export function operationIdOf(route: ContractRoute): string {
	const version = route.version ?? 1

	return version === 1 ? route.operationId : `${route.operationId}V${version}`
}

/**
 * The operation across the contract: `<audience>.<operationId>`
 * (`console.listOrganizations`). One operationId may live in several
 * audiences, each its own document; this is what a scenario is set on and
 * what its tag names (`@console.listOrganizations:empty`).
 */
export function operationKeyOf(route: ContractRoute): string {
	return `${route.audience}.${operationIdOf(route)}`
}

function operationOf(
	route: ContractRoute,
	components: SchemaComponents,
	requiredActions?: ContractRequiredActions,
): JsonObject {
	const parameters = [
		...headerParameters(route, components),
		...pathParameters(route, components),
		...(route.query ? queryParameters(route.query, components) : []),
	]
	const pagination = paginationOf(route)

	return {
		...(route.description
			? {
					description: route.description,
				}
			: {}),
		operationId: operationIdOf(route),
		...(parameters.length > 0
			? {
					parameters,
				}
			: {}),
		...(route.body
			? {
					requestBody: {
						content: {
							'application/json': {
								schema: toJsonSchema(route.body, 'input', components),
							},
						},
						required: true,
					},
				}
			: {}),
		responses: {
			[route.status]: {
				description: route.summary,
				...(route.response
					? {
							content: {
								'application/json': {
									schema: toJsonSchema(route.response, 'output', components),
								},
							},
						}
					: {}),
			},
			...errorResponses(route, components, requiredActions),
		},
		...(route.access && route.access !== 'public'
			? {
					security: route.optionalAuth
						? OPTIONAL_BEARER_SECURITY
						: BEARER_SECURITY,
				}
			: {}),
		summary: route.summary,
		tags: [
			route.tag,
		],
		...(route.access
			? {
					[ACCESS_EXTENSION]: route.optionalAuth
						? OPTIONAL_ACCESS
						: route.access,
				}
			: {}),
		...(isHeldByPendingStep(route, requiredActions)
			? {
					[REQUIRED_ACTIONS_EXTENSION]: Array.isArray(
						route.allowRequiredActions,
					)
						? [
								...route.allowRequiredActions,
							].sort()
						: 'any',
				}
			: {}),
		...(route.can
			? {
					'x-can': route.can,
				}
			: {}),
		...(route.impact
			? {
					'x-impact': route.impact,
				}
			: {}),
		...(pagination
			? {
					'x-pagination': pagination,
				}
			: {}),
	}
}

/**
 * The OpenAPI document of one audience, the shape `Server.create` publishes.
 * An action route also carries the two decisions the Design made about it —
 * `x-impact` (`'read'`/`'none'`, `CTL-9`) and `x-can` (`'guarded'`/`'none'`,
 * `ENT-9`) — so the docs show them beside the operation. `diffContract` does
 * not compare them: the real API states them through the routes it serves.
 *
 * Every schema with `.meta({ id })` is one component, `$ref`'d wherever it
 * sits, as the server publishes it. Each error status lists the catalogue
 * codes the route declares (`exceptions`), and a list paged by cursor says so
 * in `x-pagination`. Neither is compared either. A contract with `locales`
 * states the optional `x-locale` header and `request.locale_unsupported` on
 * every operation, as `Server.create` does with the same locales. A contract
 * with `document` has the last word on what comes out.
 */
export function contractDocument(
	contract: Contract,
	audience: string,
): ContractDocument {
	const paths: Record<string, Record<string, JsonObject>> = {}
	const components: SchemaComponents = new Map([
		[
			EXCEPTION_SCHEMA_NAME,
			EXCEPTION_SCHEMA as unknown as SchemaObject,
		],
	])

	for (const route of contract.routes) {
		if (route.audience !== audience) {
			continue
		}

		const path = `/api/v${route.version}/${audience}/${route.path}`

		paths[path] = {
			...paths[path],
			[route.method.toLowerCase()]: operationOf(
				route,
				components,
				contract.requiredActions,
			),
		}
	}

	withLocaleHeader(
		{
			paths,
		},
		contract.locales,
	)

	const requiresSession = contract.routes.some(
		(route) =>
			route.audience === audience && (route.access ?? 'public') !== 'public',
	)

	const document: ContractDocument = {
		components: {
			schemas: Object.fromEntries(
				[
					...components,
				].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
			),
			...(requiresSession
				? {
						securitySchemes: {
							[BEARER_SCHEME_NAME]: BEARER_SCHEME,
						},
					}
				: {}),
		},
		info: {
			title: `${contract.title} · ${audience}`,
			version: '1.0.0',
		},
		openapi: OPENAPI_VERSION,
		paths,
	}

	return contract.document?.(document, audience) ?? document
}

/**
 * Walks the routes of each audience through one component map, as
 * {@link contractDocument} writes that audience's document: an id names one
 * schema per document. One audience giving an id two shapes is refused —
 * here, at the contract's own definition, rather than at the server's boot.
 * Two audiences may each have their own `Product`, each document with its
 * shape; a document that joins them (an API reference of every audience) is
 * the one to tell them apart.
 */
export function checkComponentNames(routes: readonly ContractRoute[]): void {
	const componentsByAudience = new Map<string, SchemaComponents>()

	for (const route of routes) {
		const components: SchemaComponents =
			componentsByAudience.get(route.audience) ?? new Map()

		componentsByAudience.set(route.audience, components)

		try {
			operationOf(route, components)
		} catch (error) {
			const isNameClash =
				error instanceof Error &&
				error.message.startsWith('[openapi] two different schemas')

			if (!isNameClash) {
				throw error
			}

			throw new Error(
				`${error.message} — in the audience '${route.audience}', at ${route.method} /v${route.version}/${route.audience}/${route.path}`,
				{
					cause: error,
				},
			)
		}
	}
}

/** The audiences a contract declares: those its routes serve, and those it names ahead of any route. */
export function audiencesOf(contract: Contract): string[] {
	return [
		...new Set([
			...contract.routes.map((route) => route.audience),
			...(contract.audiences ?? []),
		]),
	].sort()
}
