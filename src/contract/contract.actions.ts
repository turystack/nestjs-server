import type {
	ContractMethod,
	ContractRoute,
} from '@/contract/contract.types.js'
import type { SchemaObject } from '@/openapi/openapi.types.js'
import {
	isNullableSchema,
	toInlineJsonSchema,
} from '@/openapi/openapi.utils.js'

/** `{order_id}`: a path param, named in snake_case like every wire key. */
const PARAM = /^\{[a-z][a-z0-9]*(?:_[a-z0-9]+)*\}$/

/**
 * A custom method's verb as the path spells it (`CTL-7`): one camelCase word
 * (`cancel`, `markPaid`) or kebab-case words (`mark-paid`), letters only. The
 * one grammar `verbKey` maps onto the snake_case keys `?action=` and `can`
 * take, and `CanSchema` of `@turystack/fields` accepts exactly those keys.
 */
export const VERB = /^(?:[a-z]+(?:[A-Z][a-z]+)*|[a-z]+(?:-[a-z]+)+)$/

/** A verb as the wire keys it — `?action=`, `can.<key>`: snake_case letters. */
export const VERB_KEY = /^[a-z]+(?:_[a-z]+)*$/

/** The confirmations an impact read's mocks show, one scenario each (`CTL-9`). */
export const IMPACT_SCENARIOS = [
	'default',
	'notice',
	'blocked',
	'irreversible',
] as const

/**
 * An action route, as its path spells it. On an `item` (`orders/{order_id}`)
 * it declares `impact` and `can`; on a `collection` — or any target that is
 * not one record (`orders:bulk-cancel`, `DELETE orders`, `session:sign-out`) —
 * it declares `impact` only, since there is no record whose read carries a
 * verdict.
 */
export type RouteAction = {
	/** The verb on the wire — `?action=` and `can.<verb>` — snake_case: `mark_paid`. */
	key: string
	scope: 'collection' | 'item'
	/** What it acts on: `orders/{order_id}`, or `orders` for a collection action. */
	target: string
	/** As the path spells it: `cancel`, `mark-paid`; `delete` for a `DELETE`. */
	verb: string
}

/**
 * The verb as a closed-set value on the wire: lowercase snake_case, like every
 * other enum value (`turystack-modeling-pattern` › `TAB-10`). `mark-paid` and
 * `markPaid` in the path are both `mark_paid` in `?action=` and in `can` —
 * which is why `defineContract` refuses the two on one target.
 */
export function verbKey(verb: string): string {
	return verb
		.replaceAll(/([A-Z])/g, '_$1')
		.replaceAll('-', '_')
		.toLowerCase()
}

/**
 * What is wrong with a contract path's shape, or `undefined`. A path has no
 * empty segment (no trailing `/`), names each param `{snake_case}`, and holds
 * at most one `:` — the custom method of its last segment (`CTL-7`), whose
 * verb is camelCase or kebab-case and whose method is `POST`.
 */
export function pathProblem(route: {
	method: ContractMethod
	path: string
}): string | undefined {
	const segments = route.path.split('/')

	const hasEmptySegment = segments.some((segment) => segment === '')

	if (hasEmptySegment) {
		return 'a path has no empty segment — no trailing "/" and no "//"'
	}

	for (const [index, segment] of segments.entries()) {
		const colon = segment.indexOf(':')

		if (colon !== -1 && index !== segments.length - 1) {
			return `'${segment}' holds a ":" — a custom method is the last segment's ("orders/{order_id}:cancel"), CTL-7`
		}

		const target = colon === -1 ? segment : segment.slice(0, colon)

		const opensBrace = target.includes('{')
		const closesBrace = target.includes('}')
		const isParam = PARAM.test(target)

		if ((opensBrace || closesBrace) && !isParam) {
			return `'${target}' is not a path param — a param is "{snake_case}", like every wire key: {order_id}`
		}

		if (colon === -1) {
			continue
		}

		const verb = segment.slice(colon + 1)

		if (target === '') {
			return `'${segment}' has no target — a custom method follows a resource: "orders/{order_id}:cancel", "orders:bulk-cancel"`
		}

		const isVerb = VERB.test(verb)

		if (!isVerb) {
			return `':${verb}' is not a custom method's verb — one camelCase word or kebab-case words, letters only ("cancel", "markPaid", "mark-paid"), CTL-7`
		}

		if (route.method !== 'POST') {
			return `a custom method is POST, never ${route.method} (CTL-7)`
		}
	}

	return undefined
}

/**
 * The action a route performs, or `undefined` when it is not an action route.
 * Every custom method is one (`orders/{order_id}:cancel`, `orders:bulk-cancel`,
 * `session:sign-out`), whatever its HTTP method — `pathProblem` refuses a
 * non-POST one — and so is every `DELETE`. A step of the auth surface
 * (`sign-in`) and plain CRUD are not. An item's action declares both
 * decisions; any other target's declares `impact` only.
 */
export function actionOf(route: {
	method: ContractMethod
	path: string
}): RouteAction | undefined {
	const segments = route.path.split('/')
	const last = segments.at(-1) ?? ''
	const colon = last.indexOf(':')

	if (colon !== -1) {
		const target = last.slice(0, colon)
		const verb = last.slice(colon + 1)
		const targetIsParam = PARAM.test(target)

		return {
			key: verbKey(verb),
			scope: targetIsParam ? 'item' : 'collection',
			target: [
				...segments.slice(0, -1),
				target,
			].join('/'),
			verb,
		}
	}

	if (route.method === 'DELETE') {
		const lastIsParam = PARAM.test(last)

		return {
			key: 'delete',
			scope: lastIsParam ? 'item' : 'collection',
			target: route.path,
			verb: 'delete',
		}
	}

	return undefined
}

/**
 * `GET orders/{order_id}/impact` — the impact read of an item's actions — or
 * `GET orders/impact`, of a collection's (`CTL-9`). Any method on a path whose
 * last segment is `impact` is one; `defineRoute` refuses it unless it is a GET.
 */
export function isImpactRoute(route: { path: string }): boolean {
	const segments = route.path.split('/')
	const lastSegment = segments.at(-1)

	return segments.length >= 2 && lastSegment === 'impact'
}

/** One object a JSON Schema describes: its properties, and which are required. */
type ObjectView = {
	properties: Record<string, SchemaObject>
	required: Set<string>
}

/**
 * The objects a schema can be, one per branch: `allOf` merged into one (an
 * intersection, `.extend` on a refined object), `anyOf`/`oneOf` one view per
 * branch (a union). A nullable or non-object schema has no view.
 */
function objectViews(schema: SchemaObject | undefined): ObjectView[] {
	if (!schema || isNullableSchema(schema)) {
		return []
	}

	const union = schema.anyOf ?? schema.oneOf

	if (union) {
		return union.flatMap((branch) => objectViews(branch as SchemaObject))
	}

	let views: ObjectView[] = [
		{
			properties: {
				...(schema.properties as Record<string, SchemaObject> | undefined),
			},
			required: new Set(schema.required ?? []),
		},
	]

	if (schema.type !== undefined && schema.type !== 'object') {
		return []
	}

	for (const part of schema.allOf ?? []) {
		const parts = objectViews(part as SchemaObject)

		views = views.flatMap((view) =>
			parts.map((other) => ({
				properties: {
					...view.properties,
					...other.properties,
				},
				required: new Set([
					...view.required,
					...other.required,
				]),
			})),
		)
	}

	return views
}

/** Whether a schema is a union — more than one object it could be. */
function isUnion(schema: SchemaObject | undefined): boolean {
	const views = objectViews(schema)
	const hasBranches = Boolean(schema?.anyOf ?? schema?.oneOf)

	return views.length > 1 || hasBranches
}

/** The one object a schema describes, or `undefined` for a union or a non-object. */
function singleObject(
	schema: SchemaObject | undefined,
): ObjectView | undefined {
	if (!schema) {
		return undefined
	}

	const schemaIsUnion = isUnion(schema)

	if (schemaIsUnion) {
		return undefined
	}

	return objectViews(schema)[0]
}

type Scalar = 'boolean' | 'integer' | 'string' | 'string|null'

function isScalar(schema: SchemaObject | undefined, scalar: Scalar): boolean {
	if (!schema) {
		return false
	}

	if (scalar === 'string|null') {
		const branches = (schema.anyOf ?? schema.oneOf ?? []) as SchemaObject[]
		const schemaType = schema.type
		const typeIsList = Array.isArray(schemaType)
		const types = typeIsList ? (schemaType as string[]) : []
		const typesHoldString = types.includes('string')
		const typesHoldNull = types.includes('null')
		const branchesHoldString = branches.some(
			(branch) => branch.type === 'string',
		)
		const branchesHoldNull = branches.some(
			(branch) => (branch.type as string) === 'null',
		)

		return (
			(schema.type === 'string' && isNullableSchema(schema)) ||
			(types.length === 2 && typesHoldString && typesHoldNull) ||
			(branches.length === 2 && branchesHoldString && branchesHoldNull)
		)
	}

	return (
		schema.type === scalar &&
		!isNullableSchema(schema) &&
		!schema.anyOf &&
		!schema.oneOf
	)
}

/** The shape a response must answer, type by type: a scalar, an array of one, or an object. */
type Shape =
	| Scalar
	| {
			array: Shape
	  }
	| {
			object: Record<string, Shape>
	  }

/**
 * `ActionImpactSchema` of `@turystack/fields`, as JSON Schema types: what every
 * impact read answers, exactly — five keys, all required, none other.
 */
const IMPACT_SHAPE: Shape = {
	object: {
		action: 'string',
		blocking: {
			array: {
				object: {
					code: 'string',
					count: 'integer',
				},
			},
		},
		impacted: {
			array: {
				object: {
					count: 'integer',
					kind: 'string',
					sample: {
						array: {
							object: {
								id: 'string',
								label: 'string',
							},
						},
					},
				},
			},
		},
		notice: 'string|null',
		reversible: 'boolean',
	},
}

/** Where a schema departs from a shape, as a path and what it expected; `undefined` when it matches. */
function shapeProblem(
	schema: SchemaObject | undefined,
	shape: Shape,
	at: string,
): string | undefined {
	if (typeof shape === 'string') {
		const matchesScalar = isScalar(schema, shape)

		return matchesScalar ? undefined : `${at} is not ${shape}`
	}

	if ('array' in shape) {
		if (schema?.type !== 'array' || isNullableSchema(schema)) {
			return `${at} is not an array`
		}

		return shapeProblem(schema.items as SchemaObject, shape.array, `${at}[]`)
	}

	const schemaIsUnion = isUnion(schema)

	if (schemaIsUnion) {
		return `${at} is a union — the client reads one shape`
	}

	const view = singleObject(schema)

	if (!view) {
		return `${at} is not an object`
	}

	const expected = Object.keys(shape.object)
	const extra = Object.keys(view.properties).filter(
		(key) => !expected.includes(key),
	)

	if (extra.length > 0) {
		return `${at} has ${extra.join(', ')}, which ActionImpactSchema does not`
	}

	for (const key of expected) {
		const isRequired = view.required.has(key)

		if (!isRequired) {
			return `${at}.${key} is not required`
		}

		const problem = shapeProblem(
			view.properties[key],
			shape.object[key],
			`${at}.${key}`,
		)

		if (problem) {
			return problem
		}
	}

	return undefined
}

/** The query of a route as a client sends it, when it is one object. */
function queryOf(route: ContractRoute): ObjectView | undefined {
	return singleObject(
		route.query ? toInlineJsonSchema(route.query, 'input') : undefined,
	)
}

/**
 * What is wrong with an impact read's `?action=`: it must be a required enum
 * of snake_case verb keys, read on the input side as a client sends it.
 * `undefined` when it is one.
 */
export function impactQueryProblem(route: ContractRoute): string | undefined {
	const query = queryOf(route)

	if (!query?.properties.action) {
		return 'takes `query: z.object({ action: z.enum([...]) })`, one value per action it previews'
	}

	const actionIsRequired = query.required.has('action')

	if (!actionIsRequired) {
		return '`action` of its query is optional — the read is of one action, so `?action=` is required'
	}

	const values = query.properties.action.enum ?? []

	if (values.length === 0) {
		return '`action` of its query is not an enum — list the verbs it previews: z.enum([...])'
	}

	const wrong = values.filter((value) => {
		if (typeof value !== 'string') {
			return true
		}

		const isVerbKey = VERB_KEY.test(value)

		return !isVerbKey
	})

	if (wrong.length > 0) {
		return `\`action\` lists ${wrong.map((value) => JSON.stringify(value)).join(', ')} — each value is a verb as the wire keys it, snake_case letters ('mark_paid')`
	}

	return undefined
}

/** The values `?action=` accepts on an impact read; empty when its query is not the one `impactQueryProblem` accepts. */
export function impactActions(route: ContractRoute): string[] {
	const queryProblem = impactQueryProblem(route)

	if (queryProblem) {
		return []
	}

	return (queryOf(route)?.properties.action?.enum ?? []).filter(
		(value): value is string => typeof value === 'string',
	)
}

/**
 * Where an impact read's response departs from `ActionImpactSchema`, by JSON
 * Schema type — a key named right and typed wrong is caught, and so is a
 * union; `undefined` when it answers that shape exactly.
 */
export function impactResponseProblem(
	route: ContractRoute,
): string | undefined {
	if (!route.response) {
		return 'has no response'
	}

	return shapeProblem(
		toInlineJsonSchema(route.response),
		IMPACT_SHAPE,
		'response',
	)
}

/**
 * What is wrong with how an item read publishes the verdict of `key`, or
 * `undefined`: `can` is required at the response's top level — on every branch
 * of a union — as an object whose `<key>` is required and is a verdict:
 * `allowed` a required boolean, `reason` a required string or null. Read from
 * the response's JSON Schema, the document the real API is compared on, so a
 * `can` spread in through `.extend` or an intersection is found the way a
 * client finds it, and a key named right and typed wrong is not.
 */
export function verdictProblem(
	route: ContractRoute,
	key: string,
): string | undefined {
	if (!route.response) {
		return 'has no response'
	}

	return schemaVerdictProblem(toInlineJsonSchema(route.response), key)
}

/**
 * The collection's list read of an item — `orders` for `orders/{order_id}` —
 * or `undefined` when the target is not an item.
 */
export function listPathOf(target: string): string | undefined {
	const segments = target.split('/')
	const last = segments.at(-1) ?? ''
	const lastIsParam = PARAM.test(last)

	if (!lastIsParam || segments.length < 2) {
		return undefined
	}

	return segments.slice(0, -1).join('/')
}

/**
 * What is wrong with how a list read publishes the verdict of `key` on each
 * of its records, or `undefined`: the response is the `PaginatedResponse`
 * envelope — on every branch of a union, `data` a required array — and each
 * item of `data` carries `can.<key>` exactly as the item read does
 * (`verdictProblem`). A row's menu renders the action from what the list
 * already returned, never from one read per row (ENT-9).
 */
export function listVerdictProblem(
	route: ContractRoute,
	key: string,
): string | undefined {
	if (!route.response) {
		return 'has no response'
	}

	const views = objectViews(toInlineJsonSchema(route.response))

	if (views.length === 0) {
		return 'answers no object'
	}

	for (const view of views) {
		const branch = views.length > 1 ? ' on a branch of its union' : ''
		const data = view.properties.data
		const dataIsRequired = view.required.has('data')

		if (
			!data ||
			!dataIsRequired ||
			data.type !== 'array' ||
			isNullableSchema(data)
		) {
			return `has no required data array${branch} — a list answers PaginatedResponseSchema(<item>)`
		}

		const problem = schemaVerdictProblem(data.items as SchemaObject, key)

		if (problem) {
			return `${branch ? `${branch.trim()}, ` : ''}on each item of data ${problem}`
		}
	}

	return undefined
}

/** `verdictProblem` on a schema already in JSON Schema form. */
function schemaVerdictProblem(
	schema: SchemaObject | undefined,
	key: string,
): string | undefined {
	const views = objectViews(schema)

	if (views.length === 0) {
		return 'answers no object'
	}

	for (const view of views) {
		const branch = views.length > 1 ? ' on a branch of its union' : ''

		if (!view.properties.can) {
			return `has no top-level can${branch}`
		}

		const canIsRequired = view.required.has('can')

		if (!canIsRequired) {
			return `has can optional${branch} — every read carries the verdicts`
		}

		const can = singleObject(view.properties.can)

		if (!can) {
			return `has a can that is not one object${branch}`
		}

		if (!can.properties[key]) {
			return `has no can.${key}${branch}`
		}

		const verdictIsRequired = can.required.has(key)

		if (!verdictIsRequired) {
			return `has can.${key} optional${branch}`
		}

		const verdict = singleObject(can.properties[key])
		const verdictProblemMessage = `has a can.${key} that is not a verdict — { allowed: boolean, reason: string | null }, both required${branch}`

		if (!verdict) {
			return verdictProblemMessage
		}

		const allowedIsRequired = verdict.required.has('allowed')

		if (!allowedIsRequired) {
			return verdictProblemMessage
		}

		const allowedIsBoolean = isScalar(verdict.properties.allowed, 'boolean')

		if (!allowedIsBoolean) {
			return verdictProblemMessage
		}

		const reasonIsRequired = verdict.required.has('reason')

		if (!reasonIsRequired) {
			return verdictProblemMessage
		}

		const reasonIsStringOrNull = isScalar(
			verdict.properties.reason,
			'string|null',
		)

		if (!reasonIsStringOrNull) {
			return verdictProblemMessage
		}
	}

	return undefined
}
