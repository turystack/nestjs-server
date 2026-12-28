import { z } from 'zod'

import type { RouteAccess } from '@/route.access.js'

import { actionOf, isImpactRoute } from '@/contract/contract.actions.js'
import type {
	ContractFailure,
	ContractKind,
	ContractMethod,
	ContractMock,
	ContractMockInput,
} from '@/contract/contract.types.js'
import type { RouteExceptionClass } from '@/decorators/route.decorator.js'
import { stableStringify } from '@/openapi/openapi.utils.js'

/** The message the access guard answers a missing permission with. */
export const FORBIDDEN_MESSAGE =
	'You are not authorized to perform this action.'

/** The audience whose routes are public: no permission, so no `denied`. */
const PUBLIC_AUDIENCE = 'auth'

const FALLBACK_INSTANT = '2026-01-01T00:00:00.000Z'

/** A string a format accepts, when the field gives no `example`. */
const FORMAT_FALLBACK: Record<string, string> = {
	cuid: 'cjld2cjxh0000qzrmn831i7rn',
	date: '2026-01-01',
	datetime: FALLBACK_INSTANT,
	email: 'person@example.com',
	ipv4: '192.0.2.1',
	url: 'https://example.com',
	uuid: '01930f4a-0000-7000-8000-000000000000',
}

/** What a kind requires of the route it is declared on. */
const KIND_SHAPE: Record<
	ContractKind,
	{
		accepts: (route: { method: ContractMethod; path: string }) => boolean
		describes: string
	}
> = {
	action: {
		accepts: (route) =>
			route.method === 'POST' && actionOf(route) !== undefined,
		describes: 'a POST custom method (`orders/{order_id}:cancel`)',
	},
	create: {
		accepts: (route) =>
			route.method === 'POST' && actionOf(route) === undefined,
		describes: 'a POST on a collection that is no custom method',
	},
	delete: {
		accepts: (route) => route.method === 'DELETE',
		describes: 'a DELETE',
	},
	list: {
		accepts: (route) => route.method === 'GET',
		describes: 'a GET answering `{ data: [...] }`',
	},
	read: {
		accepts: (route) => route.method === 'GET',
		describes: 'a GET of one record',
	},
	update: {
		accepts: (route) => route.method === 'PATCH' || route.method === 'PUT',
		describes: 'a PATCH or a PUT',
	},
}

export const CONTRACT_KINDS = Object.keys(KIND_SHAPE) as ContractKind[]

type Def = {
	defaultValue?: unknown
	element?: z.ZodType
	entries?: Record<string, unknown>
	format?: string
	getter?: () => z.ZodType
	in?: z.ZodType
	innerType?: z.ZodType
	items?: z.ZodType[]
	left?: z.ZodType
	options?: z.ZodType[]
	right?: z.ZodType
	shape?: Record<string, z.ZodType>
	type: string
	values?: unknown[]
}

function defOf(schema: z.ZodType): Def {
	return (
		schema as unknown as {
			_zod: {
				def: Def
			}
		}
	)._zod.def
}

const WRAPPERS = new Set([
	'catch',
	'nonoptional',
	'optional',
	'prefault',
	'readonly',
])

/** The schema a wrapper, a pipe or a lazy stands for on its input side. */
function innerOf(schema: z.ZodType): z.ZodType | undefined {
	const def = defOf(schema)

	if (
		WRAPPERS.has(def.type) ||
		def.type === 'nullable' ||
		def.type === 'default'
	) {
		return def.innerType
	}

	if (def.type === 'pipe') {
		return def.in
	}

	if (def.type === 'lazy') {
		return def.getter?.()
	}

	return undefined
}

/** The `example` a field's `.meta()` declares, on it or on what it wraps. */
function declaredExample(schema: z.ZodType):
	| {
			value: unknown
	  }
	| undefined {
	let current: z.ZodType | undefined = schema

	while (current) {
		const meta = z.globalRegistry.get(current) as
			| {
					example?: unknown
			  }
			| undefined
		const hasExample = meta !== undefined && Object.hasOwn(meta, 'example')

		if (hasExample) {
			return {
				value: meta.example,
			}
		}

		current = innerOf(current)
	}

	return undefined
}

/**
 * A declared example as the schema's input takes it: an instant written as
 * an ISO string becomes a `Date` where the field is `z.date()`, the shape the
 * real use-case hands its response in.
 */
function coerced(schema: z.ZodType, value: unknown): unknown {
	const def = defOf(schema)

	if (def.type === 'date') {
		return typeof value === 'string' ? new Date(value) : value
	}

	if (value === null || value === undefined) {
		return value
	}

	const inner = innerOf(schema)

	if (inner) {
		return coerced(inner, value)
	}

	if (def.type === 'object' && def.shape && typeof value === 'object') {
		const shape = def.shape

		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>).map(([key, field]) => [
				key,
				shape[key] ? coerced(shape[key], field) : field,
			]),
		)
	}

	if (def.type === 'array' && def.element && Array.isArray(value)) {
		const element = def.element

		return value.map((item) => coerced(element, item))
	}

	if (def.type === 'union' && def.options) {
		for (const option of def.options) {
			const candidate = coerced(option, value)
			const fits = option.safeParse(candidate).success

			if (fits) {
				return candidate
			}
		}
	}

	return value
}

type Example =
	| {
			value: unknown
	  }
	| undefined

/**
 * A value of the schema's input built from the `example` of each field, or
 * `undefined` when one required field has neither an example nor a value its
 * type alone gives. An array without an example holds one generated item; an
 * optional field without one is left out, a nullable one is `null`.
 */
export function exampleOf(schema: z.ZodType): Example {
	const declared = declaredExample(schema)

	if (declared) {
		return {
			value: coerced(schema, declared.value),
		}
	}

	const def = defOf(schema)

	switch (def.type) {
		case 'optional':
			return {
				value: undefined,
			}
		case 'nullable':
			return {
				value: null,
			}
		case 'default': {
			const inner = def.innerType && exampleOf(def.innerType)

			return (
				inner ?? {
					value:
						typeof def.defaultValue === 'function'
							? (def.defaultValue as () => unknown)()
							: def.defaultValue,
				}
			)
		}
		case 'catch':
		case 'nonoptional':
		case 'pipe':
		case 'prefault':
		case 'readonly':
		case 'lazy': {
			const inner = innerOf(schema)

			return inner ? exampleOf(inner) : undefined
		}
		case 'object':
			return objectExample(def.shape ?? {})
		case 'array': {
			const item = def.element && exampleOf(def.element)

			return {
				value: item
					? [
							item.value,
						]
					: [],
			}
		}
		case 'union':
			return firstExample(def.options ?? [])
		case 'intersection': {
			const left = def.left && exampleOf(def.left)
			const right = def.right && exampleOf(def.right)

			return left && right
				? {
						value: {
							...(left.value as object),
							...(right.value as object),
						},
					}
				: undefined
		}
		case 'tuple': {
			const items = (def.items ?? []).map(exampleOf)
			const complete = items.every((item) => item !== undefined)

			return complete
				? {
						value: items.map((item) => item?.value),
					}
				: undefined
		}
		case 'enum':
			return {
				value: Object.values(def.entries ?? {})[0],
			}
		case 'literal':
			return {
				value: def.values?.[0],
			}
		case 'string':
			return {
				value: FORMAT_FALLBACK[def.format ?? ''] ?? 'string',
			}
		case 'number':
			return {
				value: 0,
			}
		case 'boolean':
			return {
				value: false,
			}
		case 'date':
			return {
				value: new Date(FALLBACK_INSTANT),
			}
		case 'null':
			return {
				value: null,
			}
		case 'record':
			return {
				value: {},
			}
		default:
			return undefined
	}
}

function objectExample(shape: Record<string, z.ZodType>): Example {
	const value: Record<string, unknown> = {}

	for (const [key, field] of Object.entries(shape)) {
		const example = exampleOf(field)

		if (example === undefined) {
			return undefined
		}

		if (example.value !== undefined) {
			value[key] = example.value
		}
	}

	return {
		value,
	}
}

function firstExample(options: z.ZodType[]): Example {
	for (const option of options) {
		const example = exampleOf(option)

		if (example) {
			return example
		}
	}

	return undefined
}

type PageMeta = {
	limit?: unknown
	page?: unknown
	total_items?: unknown
	total_pages?: unknown
}

/** The page size a list answers when the request asks for none, if its query says. */
function defaultLimitOf(query: z.ZodType | undefined): number | undefined {
	const parsed = query?.safeParse({})
	const pagination = parsed?.success
		? (
				parsed.data as {
					pagination?: {
						limit?: unknown
					}
				}
			).pagination
		: undefined

	return typeof pagination?.limit === 'number' ? pagination.limit : undefined
}

/**
 * A list's envelope made to agree with its rows: `total_items` the rows it
 * holds, one page or none, the query's page size. Anything that is not a
 * `{ data: [...] }` is returned as it is.
 */
function consistentPage(
	value: unknown,
	rows: unknown[] | undefined,
	limit: number | undefined,
): unknown {
	const isEnvelope =
		typeof value === 'object' &&
		value !== null &&
		Array.isArray(
			(
				value as {
					data?: unknown
				}
			).data,
		)

	if (!isEnvelope) {
		return value
	}

	const envelope = value as {
		data: unknown[]
		meta?: PageMeta
	}
	const data = rows ?? envelope.data
	const meta = envelope.meta
	const counted =
		typeof meta === 'object' && meta !== null && 'total_items' in meta

	return {
		...envelope,
		data,
		...(counted
			? {
					meta: {
						...meta,
						...(limit === undefined
							? {}
							: {
									limit,
								}),
						page: 1,
						total_items: data.length,
						total_pages: data.length > 0 ? 1 : 0,
					},
				}
			: {}),
	}
}

type DerivableRoute = {
	access?: RouteAccess
	audience: string
	exceptions?: readonly RouteExceptionClass[]
	kind?: ContractKind
	method: ContractMethod
	mocks?: Record<string, ContractMockInput<unknown, never>>
	path: string
	query?: z.ZodType
	response?: z.ZodType
	unreachable?: Readonly<Record<string, string>>
}

/** A catalogue class, told apart from a mock written as a function by its static `code`. */
function isExceptionClass(value: unknown): value is RouteExceptionClass {
	return (
		typeof value === 'function' &&
		typeof (value as Partial<RouteExceptionClass>).code === 'string'
	)
}

/** What the real API answers when a catalogue class is thrown: its status, code and message. */
export function failureOf(
	ExceptionClass: RouteExceptionClass,
): ContractFailure {
	const instance = exceptionInstanceOf(ExceptionClass)
	const metadata = instance.metadata

	return {
		code: ExceptionClass.code,
		failure: true,
		message: instance.message,
		...(metadata && Object.keys(metadata).length > 0
			? {
					metadata,
				}
			: {}),
		statusCode: instance.statusCode,
	}
}

/** The code of the pending-step refusal (`RequiredActionError` of `@turystack/exceptions`). */
const REQUIRED_ACTION_CODE = 'access.required_action'

/**
 * A catalogue class built to read its status, message and metadata. The
 * pending-step refusal refuses to be built with no step, so it is built with
 * a placeholder one; every other class takes no argument.
 */
export function exceptionInstanceOf(ExceptionClass: RouteExceptionClass): {
	message: string
	metadata?: Record<string, unknown>
	statusCode: number
} {
	const isPendingStep = ExceptionClass.code === REQUIRED_ACTION_CODE
	const Build = ExceptionClass as unknown as new (
		...args: unknown[]
	) => {
		message: string
		metadata?: Record<string, unknown>
		statusCode: number
	}

	return isPendingStep
		? new Build([
				{
					kind: 'required_action',
				},
			])
		: new Build()
}

/** The scenario a declared exception answers under: its code past the module, `iam.slug_taken` → `slug_taken`. */
export function exceptionScenario(ExceptionClass: RouteExceptionClass): string {
	return ExceptionClass.code.slice(ExceptionClass.code.lastIndexOf('.') + 1)
}

/** The route's response built from its examples, or an error saying what to write instead. */
function schemaExample(route: DerivableRoute, scenario: string): unknown {
	const where = `[contract] ${route.method} ${route.path}`
	const response = route.response as z.ZodType
	const example = exampleOf(response)

	if (!example) {
		throw new Error(
			`${where}: no '${scenario}' mock is written and the response cannot be built from its fields — give each required field an \`example\` in its .meta(), or write the mock`,
		)
	}

	const value = consistentPage(
		example.value,
		undefined,
		defaultLimitOf(route.query),
	)
	const parsed = response.safeParse(value)

	if (!parsed.success) {
		throw new Error(
			`${where}: the '${scenario}' mock built from the response's examples does not fit it (${parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ')}) — fix the field's \`example\`, or write the mock`,
		)
	}

	return value
}

function isFailureValue(value: unknown): value is ContractFailure {
	return (
		typeof value === 'object' &&
		value !== null &&
		(value as Partial<ContractFailure>).failure === true
	)
}

/** Two failures a client cannot tell apart: the same status and code. */
function sameFailure(left: unknown, right: ContractFailure): boolean {
	return (
		isFailureValue(left) &&
		left.statusCode === right.statusCode &&
		left.code === right.code
	)
}

function redundant(where: string, scenario: string): Error {
	return new Error(
		`${where}: '${scenario}' is written, and the route's kind derives it with the same status and code — delete it from \`mocks\``,
	)
}

/** A value as the wire carries it, keys sorted: two mocks a client cannot tell apart print the same. */
function wireText(value: unknown): string {
	return stableStringify(JSON.parse(JSON.stringify(value ?? null)))
}

/** The default the examples build, or nothing when they build none that fits. */
function schemaExampleOrNothing(route: DerivableRoute):
	| {
			value: unknown
	  }
	| undefined {
	try {
		return {
			value: schemaExample(route, 'default'),
		}
	} catch {
		return undefined
	}
}

/**
 * The scenarios a kind gives a route on top of what it writes: `denied` (the
 * access guard's 403) on a route that holds a permission, `empty` (no rows)
 * on a list, and one per declared exception no written mock answers, under
 * its code's name. `unreachable` leaves one out, with its reason.
 */
function kindScenarios(
	route: DerivableRoute & {
		kind: ContractKind
	},
	written: Record<string, ContractMock<unknown, never>>,
): Record<string, ContractMock<unknown, never>> {
	const where = `[contract] ${route.method} ${route.path}`
	const shape = KIND_SHAPE[route.kind]

	if (!shape) {
		throw new Error(
			`${where}: kind '${String(route.kind)}' is none of ${CONTRACT_KINDS.join(', ')}`,
		)
	}

	const impactRead = isImpactRoute(route)
	const accepted = shape.accepts(route)

	if (impactRead || !accepted) {
		throw new Error(
			`${where}: kind '${route.kind}' is ${shape.describes}${impactRead ? ', and an impact read declares no kind — its four confirmations are written or declared unreachable' : ''}`,
		)
	}

	const derived: Record<string, ContractMock<unknown, never>> = {}

	const holdsPermission =
		route.access === undefined
			? route.audience !== PUBLIC_AUDIENCE
			: route.access === 'permission'

	if (holdsPermission) {
		derived.denied = {
			code: 'access.forbidden',
			failure: true,
			message: FORBIDDEN_MESSAGE,
			statusCode: 403,
		}
	}

	const isList = route.kind === 'list'
	const emptyIsUnreachable = Object.hasOwn(route.unreachable ?? {}, 'empty')

	if (isList && !emptyIsUnreachable && !Object.hasOwn(written, 'empty')) {
		const isEnvelope =
			route.response !== undefined &&
			Array.isArray(
				(
					exampleOf(route.response)?.value as
						| {
								data?: unknown
						  }
						| undefined
				)?.data,
			)

		if (!isEnvelope) {
			throw new Error(
				`${where}: kind 'list' answers \`{ data: [...] }\`, and this response does not — write its 'empty' mock, or declare the route another kind`,
			)
		}

		const full = schemaExample(route, 'empty')

		derived.empty = consistentPage(full, [], defaultLimitOf(route.query))
	}

	const answered = new Set(
		Object.values(written).flatMap((mock) =>
			typeof mock === 'object' && mock !== null && 'failure' in mock
				? [
						(mock as ContractFailure).code,
					]
				: [],
		),
	)

	for (const ExceptionClass of route.exceptions ?? []) {
		const scenario = exceptionScenario(ExceptionClass)
		const isAnswered = answered.has(ExceptionClass.code)

		if (sameFailure(written[scenario], failureOf(ExceptionClass))) {
			throw redundant(where, scenario)
		}

		if (!isAnswered) {
			derived[scenario] = failureOf(ExceptionClass)
		}
	}

	const derivedDenied = derived.denied

	if (
		isFailureValue(derivedDenied) &&
		sameFailure(written.denied, derivedDenied)
	) {
		throw redundant(where, 'denied')
	}

	for (const [scenario, reason] of Object.entries(route.unreachable ?? {})) {
		const isDerived = Object.hasOwn(derived, scenario) || scenario === 'empty'
		const hasReason = typeof reason === 'string' && reason.trim() !== ''

		if (!isDerived || (scenario === 'empty' && !isList)) {
			throw new Error(
				`${where}: \`unreachable\` names '${scenario}', and kind '${route.kind}' derives no such scenario here — it derives ${Object.keys(derived).join(', ') || 'none'}`,
			)
		}

		if (!hasReason) {
			throw new Error(
				`${where}: \`unreachable\` declares '${scenario}' with no reason — say why the route never answers it`,
			)
		}

		if (Object.hasOwn(written, scenario)) {
			throw new Error(
				`${where}: '${scenario}' is written and declared unreachable — a scenario is one or the other`,
			)
		}

		delete derived[scenario]
	}

	return derived
}

/**
 * Every scenario a route answers: those written in `mocks` — a catalogue
 * class there answering as the real API does when it is thrown — then the
 * `default` built from the response's examples when none is written (nothing,
 * for a route with no response), then those the route's `kind` derives. A
 * written scenario always wins over a derived one of the same name.
 */
export function deriveMocks(
	route: DerivableRoute,
): Record<string, ContractMock<unknown, never>> {
	const where = `[contract] ${route.method} ${route.path}`
	const declaredFailures = (route.exceptions ?? []).map(failureOf)

	for (const [scenario, mock] of Object.entries(route.mocks ?? {})) {
		const answersDeclaredCode = declaredFailures.some((declared) =>
			sameFailure(mock, declared),
		)

		if (answersDeclaredCode && isFailureValue(mock)) {
			throw new Error(
				`${where}: '${scenario}' writes failure(${mock.statusCode}, '${mock.code}', …) for a declared exception — write its catalogue class instead, which answers the status, code and message the real API sends`,
			)
		}
	}

	const written = Object.fromEntries(
		Object.entries(route.mocks ?? {}).map(([scenario, mock]) => [
			scenario,
			isExceptionClass(mock) ? failureOf(mock) : mock,
		]),
	) as Record<string, ContractMock<unknown, never>>
	const mocks: Record<string, ContractMock<unknown, never>> = {
		...written,
	}
	const writesDefault = Object.hasOwn(mocks, 'default')

	if (!writesDefault) {
		mocks.default = route.response
			? (schemaExample(route, 'default') as ContractMock<unknown, never>)
			: undefined
	}

	const writtenDefault = mocks.default
	const comparable =
		writesDefault &&
		typeof writtenDefault !== 'function' &&
		!isFailureValue(writtenDefault)

	if (comparable) {
		const derivedDefault = route.response
			? schemaExampleOrNothing(route)
			: {
					value: undefined,
				}
		const sameDefault =
			derivedDefault !== undefined &&
			wireText(derivedDefault.value) === wireText(writtenDefault)

		if (sameDefault) {
			throw new Error(
				`${where}: the written 'default' is the one the response's examples build — delete it from \`mocks\``,
			)
		}
	}

	if (route.kind === undefined) {
		return mocks
	}

	const derived = kindScenarios(
		{
			...route,
			kind: route.kind,
		},
		written,
	)

	for (const [scenario, mock] of Object.entries(derived)) {
		if (!Object.hasOwn(mocks, scenario)) {
			mocks[scenario] = mock
		}
	}

	return mocks
}
