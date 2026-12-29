import { audiencesOf, contractDocument } from '@/contract/contract.document.js'
import type { Contract, ContractDrift } from '@/contract/contract.types.js'
import {
	ACCESS_EXTENSION,
	OPTIONAL_ACCESS,
	REQUIRED_ACTION_CODE,
	REQUIRED_ACTIONS_EXTENSION,
} from '@/openapi/openapi.errors.js'
import { stableStringify, stripProse } from '@/openapi/openapi.utils.js'

type Json = Record<string, unknown>

/**
 * What `@turystack/nestjs-oauth` publishes and the mock's session answers, on
 * the audience that owns sign-in. A fixed list, because a tag is only a string:
 * exempting anything tagged `OAuth` would let a domain route opt out of the
 * proof by naming its tag.
 */
const LIBRARY_AUDIENCE = 'auth'
const LIBRARY_TAG = 'OAuth'
const LIBRARY_PATHS = new Set([
	'/authorize',
	'/refresh',
	'/token',
	'/transaction',
])

/** Added to every route by `Server.create`: the response projection. */
const GLOBAL_QUERY = [
	'fields',
]

const METHODS = [
	'delete',
	'get',
	'patch',
	'post',
	'put',
]

function resolve(document: Json, value: unknown, seen: string[] = []): unknown {
	const valueIsArray = Array.isArray(value)

	if (valueIsArray) {
		return value.map((item) => resolve(document, item, seen))
	}

	if (typeof value !== 'object' || value === null) {
		return value
	}

	const reference = (value as Json).$ref

	if (typeof reference === 'string') {
		const alreadySeen = seen.includes(reference)

		if (alreadySeen) {
			return {
				$ref: reference,
			}
		}

		const target = reference
			.replace('#/', '')
			.split('/')
			.reduce<unknown>(
				(node, key) => (node as Json | undefined)?.[key],
				document,
			)

		return resolve(document, target, [
			...seen,
			reference,
		])
	}

	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			resolve(document, item, seen),
		]),
	)
}

/** Lists that are sets: their order says nothing about the shape. */
const SET_KEYWORDS = new Set([
	'anyOf',
	'enum',
	'oneOf',
	'required',
	'type',
])

const inOrder = (items: unknown[]) =>
	items
		.map(
			(item) =>
				[
					stableStringify(item),
					item,
				] as const,
		)
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		.map(([, item]) => item)

function canonical(value: unknown): unknown {
	const valueIsArray = Array.isArray(value)

	if (valueIsArray) {
		return value.map(canonical)
	}

	if (typeof value !== 'object' || value === null) {
		return value
	}

	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => {
			const isSetKeyword = SET_KEYWORDS.has(key)
			const itemIsArray = Array.isArray(item)

			return [
				key,
				isSetKeyword && itemIsArray
					? inOrder(item.map(canonical))
					: canonical(item),
			]
		}),
	)
}

function print(document: Json, value: unknown): string {
	return stableStringify(canonical(stripProse(resolve(document, value))))
}

type Operation = {
	[ACCESS_EXTENSION]?: string
	[REQUIRED_ACTIONS_EXTENSION]?: string | string[]
	parameters?: Json[]
	requestBody?: Json
	responses?: Record<string, Json>
	tags?: string[]
}

/**
 * `/api/v1/console/profile` and `/profile` are one path. Only v1 is the
 * contract's: a route at `/api/v2` keeps its whole path, so it stays a distinct
 * operation and is reported instead of overwriting its v1.
 */
function pathKey(path: string, audience: string): string {
	const prefix = `/api/v1/${audience}`

	if (path === prefix) {
		return '/'
	}

	const isUnderPrefix = path.startsWith(`${prefix}/`)

	return isUnderPrefix ? path.slice(prefix.length) : path
}

/**
 * Whether an optional route holds a permission: `x-access` says only that a
 * visitor enters it, so the guards' 403 tells `@ACL` from `@Auth()`.
 */
function holdsPermission(
	document: Json,
	access: string,
	operation: Operation,
): boolean {
	return (
		access === OPTIONAL_ACCESS &&
		JSON.stringify(
			resolve(document, operation.responses?.['403'] ?? null),
		).includes('"access.forbidden"')
	)
}

function operations(document: Json, audience: string): Map<string, Operation> {
	const found = new Map<string, Operation>()

	for (const [path, item] of Object.entries(
		(document.paths ?? {}) as Record<string, Record<string, Operation>>,
	)) {
		for (const method of METHODS) {
			const operation = item[method]

			if (operation) {
				found.set(
					`${method.toUpperCase()} ${pathKey(path, audience)}`,
					operation,
				)
			}
		}
	}

	return found
}

/**
 * Whether the two sides disagree on the pending step that refuses a route.
 * The API resolves the steps for every audience at once, so an audience the
 * contract names no steps for is not judged: only the resolver knows it has
 * none. A contract that names none at all, against an API that holds the
 * route, is.
 */
function differsOnPendingStep(
	{ requiredActions }: Contract,
	audience: string,
	wanted: Operation,
	found: Operation,
): boolean {
	const isJudged =
		requiredActions === undefined ||
		requiredActions.audiences.includes(audience)
	const isDeclaredByRoute =
		wanted[REQUIRED_ACTIONS_EXTENSION] === undefined &&
		JSON.stringify(wanted.responses?.['403'] ?? '').includes(
			REQUIRED_ACTION_CODE,
		)

	return (
		isJudged &&
		!isDeclaredByRoute &&
		JSON.stringify(wanted[REQUIRED_ACTIONS_EXTENSION] ?? '') !==
			JSON.stringify(found[REQUIRED_ACTIONS_EXTENSION] ?? '')
	)
}

/** The schema alone: a 204 documents an `examples` block and no shape. */
function mediaSchema(holder: Json | undefined): Json | undefined {
	const content = holder?.content as Record<string, Json> | undefined

	return content?.['application/json']?.schema as Json | undefined
}

function successOf(
	document: Json,
	operation: Operation,
):
	| [
			string,
			Json | undefined,
	  ]
	| undefined {
	const status = Object.keys(operation.responses ?? {})
		.filter((code) => /^2\d\d$/.test(code))
		.sort()[0]

	if (!status) {
		return undefined
	}

	const response = resolve(document, operation.responses?.[status]) as
		| Json
		| undefined

	return [
		status,
		mediaSchema(response),
	]
}

function parametersAt(
	document: Json,
	operation: Operation,
	location: string,
): Json[] {
	return (operation.parameters ?? [])
		.map((parameter) => resolve(document, parameter) as Json)
		.filter((parameter) => parameter.in === location)
}

/** Each parameter by name, whether it is required, and its schema. */
function parameterSet(
	document: Json,
	operation: Operation,
	location: string,
): string {
	return parametersAt(document, operation, location)
		.filter((parameter) => !GLOBAL_QUERY.includes(parameter.name as string))
		.map(
			(parameter) =>
				`${parameter.name}:${parameter.required === true}:${print(document, parameter.schema)}`,
		)
		.sort()
		.join(',')
}

/** The headers a client must send. Names are case-insensitive on the wire. */
function requiredHeaders(document: Json, operation: Operation): string {
	return parametersAt(document, operation, 'header')
		.filter((parameter) => parameter.required === true)
		.map((parameter) => String(parameter.name).toLowerCase())
		.sort()
		.join(',')
}

function bodySchema(document: Json, operation: Operation): unknown {
	return mediaSchema(
		resolve(document, operation.requestBody) as Json | undefined,
	)
}

/** How the body is sent: `multipart/form-data` and JSON are different clients. */
function bodyMediaTypes(document: Json, operation: Operation): string {
	const body = resolve(document, operation.requestBody) as Json | undefined

	return Object.keys((body?.content ?? {}) as Json)
		.sort()
		.join(',')
}

/** An operation of the OAuth lib, which the mock's session stands in for. */
function isLibraryOperation(
	audience: string,
	key: string,
	operation: Operation,
): boolean {
	const path = key.slice(key.indexOf(' ') + 1)
	const isLibraryPath = LIBRARY_PATHS.has(path)
	const hasLibraryTag = operation.tags?.includes(LIBRARY_TAG) === true

	return audience === LIBRARY_AUDIENCE && isLibraryPath && hasLibraryTag
}

/**
 * What separates the real API from its contract, audience by audience. Empty
 * means the two documents agree on everything listed here, which is what lets a
 * frontend validated in the Design run on the real API.
 *
 * Compared, on every operation at `/api/v{version}/{audience}`:
 * - which operations exist, each version being a different operation: a route
 *   the contract declares with `version: 2` is compared at `/api/v2`, so two
 *   versions can coexist;
 * - who may call it (`x-access`): the decorators the real guards read against
 *   the contract's `access`, so neither side declares a 401 or a 403 the other
 *   does not;
 * - path and query parameters: name, whether required, and schema;
 * - the names of the required headers;
 * - the request's media types and its JSON body schema;
 * - the success status and the JSON success response schema.
 *
 * Compared as schemas means after what the document itself loses, so these
 * cannot differ here: `propertyNames`, which `cleanSchema` deletes on both
 * sides, a pattern `toJsonSchema` does not publish (the one Zod adds for a
 * format clients know, and a flagged one, so `.regex(/x/i)` is invisible), and what JSON Schema cannot
 * represent, which documents as an empty schema: `z.bigint()`, `z.map()`, and a
 * plain `z.date()` in a request. There a `z.date()` and a `z.any()` read the
 * same; in a response a `z.date()` is a `date-time` string.
 *
 * Not compared: prose (`title`, `description`, `example`, `examples` as schema
 * keywords, never as field names), tags, the permission a route holds, optional
 * headers, the error codes a route declares, the mocks' values (`verifyContract` reads those) and any audience
 * the contract does not name. `authorize`, `transaction`, `token` and `refresh`
 * on `auth` are the OAuth lib's, and are not required of a contract.
 *
 * @throws on a contract with no routes: comparing nothing proves nothing.
 */
export function diffContract(
	contract: Contract,
	real: Record<string, Json>,
): ContractDrift[] {
	if (contract.routes.length === 0) {
		throw new Error(
			`[contract] ${contract.title} declares no routes, so there is nothing to compare`,
		)
	}

	const drift: ContractDrift[] = []

	for (const audience of audiencesOf(contract)) {
		const expectedDocument = contractDocument(contract, audience) as Json
		const actualDocument = real[audience] ?? {}
		const expected = operations(expectedDocument, audience)
		const actual = operations(actualDocument, audience)
		const report = (operation: string, problem: ContractDrift['problem']) =>
			drift.push({
				audience,
				operation,
				problem,
			})

		for (const [key, wanted] of expected) {
			const found = actual.get(key)

			if (!found) {
				report(key, 'missing-in-api')
				continue
			}

			const expectedAccess = wanted[ACCESS_EXTENSION] ?? 'public'
			const actualAccess = found[ACCESS_EXTENSION] ?? 'public'

			if (
				expectedAccess !== actualAccess ||
				holdsPermission(expectedDocument, expectedAccess, wanted) !==
					holdsPermission(actualDocument, actualAccess, found) ||
				differsOnPendingStep(contract, audience, wanted, found)
			) {
				report(key, 'access')
			}

			for (const location of [
				'path',
				'query',
			]) {
				const expectedParameters = parameterSet(
					expectedDocument,
					wanted,
					location,
				)
				const actualParameters = parameterSet(actualDocument, found, location)

				if (expectedParameters !== actualParameters) {
					report(key, location === 'path' ? 'path-parameters' : 'query')
				}
			}

			const expectedHeaders = requiredHeaders(expectedDocument, wanted)
			const actualHeaders = requiredHeaders(actualDocument, found)

			if (expectedHeaders !== actualHeaders) {
				report(key, 'headers')
			}

			const expectedMediaTypes = bodyMediaTypes(expectedDocument, wanted)
			const actualMediaTypes = bodyMediaTypes(actualDocument, found)

			if (expectedMediaTypes !== actualMediaTypes) {
				report(key, 'media-type')
			}

			const expectedBody = print(
				expectedDocument,
				bodySchema(expectedDocument, wanted),
			)
			const actualBody = print(
				actualDocument,
				bodySchema(actualDocument, found),
			)

			if (expectedBody !== actualBody) {
				report(key, 'body')
			}

			const wantedSuccess = successOf(expectedDocument, wanted)
			const foundSuccess = successOf(actualDocument, found)

			if (wantedSuccess?.[0] !== foundSuccess?.[0]) {
				report(key, 'status')
			} else {
				const expectedResponse = print(expectedDocument, wantedSuccess?.[1])
				const actualResponse = print(actualDocument, foundSuccess?.[1])

				if (expectedResponse !== actualResponse) {
					report(key, 'response')
				}
			}
		}

		for (const [key, found] of actual) {
			const isExpected = expected.has(key)
			const isLibrary = isLibraryOperation(audience, key, found)

			if (!isExpected && !isLibrary) {
				report(key, 'missing-in-contract')
			}
		}
	}

	return drift
}
