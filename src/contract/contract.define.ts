import type { z } from 'zod'

import { recordContract, recordContractRoute } from '@/architecture.registry.js'
import { checkLocales } from '@/locale.js'

import {
	actionOf,
	IMPACT_SCENARIOS,
	impactActions,
	impactQueryProblem,
	impactResponseProblem,
	isImpactRoute,
	listPathOf,
	listVerdictProblem,
	pathProblem,
	verdictProblem,
} from '@/contract/contract.actions.js'
import {
	checkComponentNames,
	declaredFailures,
	operationIdOf,
	operationKeyOf,
} from '@/contract/contract.document.js'
import { deriveMocks } from '@/contract/contract.mocks.js'
import type {
	Contract,
	ContractAudienceAccess,
	ContractDocumentExtension,
	ContractFailure,
	ContractRequiredActions,
	ContractRoute,
	ContractRouteInput,
} from '@/contract/contract.types.js'
import { ACCESS_REFUSALS } from '@/openapi/openapi.errors.js'
import type { SchemaObject } from '@/openapi/openapi.types.js'
import {
	isNullableSchema,
	toInlineJsonSchema,
} from '@/openapi/openapi.utils.js'

/** An error a scenario answers with: `denied: failure(403, 'access.forbidden', '…')`. */
export function failure(
	statusCode: number,
	code: string,
	message: string,
	metadata?: Readonly<Record<string, unknown>>,
): ContractFailure {
	return {
		code,
		failure: true,
		message,
		...(metadata
			? {
					metadata,
				}
			: {}),
		statusCode,
	}
}

export function isFailure(value: unknown): value is ContractFailure {
	return (
		typeof value === 'object' &&
		value !== null &&
		(value as Partial<ContractFailure>).failure === true
	)
}

/**
 * What the real API can answer as JSON. Express writes a `null` as an empty body
 * and a string as HTML, so only an object or an array reaches a client the same
 * way from the mock and from the API.
 */
function isJsonDocument(schema: SchemaObject): boolean {
	const branches = schema.anyOf ?? schema.oneOf ?? schema.allOf

	if (isNullableSchema(schema)) {
		return false
	}

	return branches
		? branches.every((branch) => isJsonDocument(branch as SchemaObject))
		: schema.type === 'object' || schema.type === 'array'
}

/** A route's operationId: camelCase letters and digits, a verb first. */
const OPERATION_ID = /^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)*$/

/**
 * One endpoint: the shape both sides share, and what it answers while the real
 * one does not exist. The API's route contract beside each controller
 * declares it, and the controller imports its schemas from there, so the
 * mocks are loaded with it, and only `serveContract` ever answers from them.
 */
export function defineRoute<
	TResponse extends z.ZodType = z.ZodType,
	TBody extends z.ZodType = z.ZodType,
>(route: ContractRouteInput<TResponse, TBody>): ContractRoute {
	const operationIdIsCamelCase =
		typeof route.operationId === 'string' &&
		OPERATION_ID.test(route.operationId)

	if (!operationIdIsCamelCase) {
		throw new Error(
			`[contract] ${route.method} ${route.path}: operationId ${JSON.stringify(route.operationId)} — every route declares one in camelCase, the verb of its use-case and the resource (revokeInvitation, listRoles), never read off the path (CTL-15)`,
		)
	}

	const startsWithSlash = route.path.startsWith('/')

	if (startsWithSlash) {
		throw new Error(
			`[contract] ${route.method} ${route.path}: a path starts after the audience, without "/"`,
		)
	}

	const shape = pathProblem(route)

	if (shape) {
		throw new Error(`[contract] ${route.method} ${route.path}: ${shape}`)
	}

	const routeIsImpactRead = isImpactRoute(route)

	if (routeIsImpactRead && route.method !== 'GET') {
		throw new Error(
			`[contract] ${route.method} ${route.path}: \`impact\` is a read — GET <target>/impact?action=<verb>; the action itself stays a custom method or the DELETE (CTL-9)`,
		)
	}

	if (route.response && route.status === 204) {
		throw new Error(
			`[contract] ${route.method} ${route.path}: a 204 has no response`,
		)
	}

	if (!route.response && route.status === 202) {
		throw new Error(
			`[contract] ${route.method} ${route.path}: a 202 answers the operation it accepted — \`response: AsyncOperationSchema()\` of @turystack/fields, with its id, status and poll link (CTL-17)`,
		)
	}

	if (route.response) {
		const responseSchema = toInlineJsonSchema(route.response)
		const responseIsJsonDocument = isJsonDocument(responseSchema)

		if (!responseIsJsonDocument) {
			throw new Error(
				`[contract] ${route.method} ${route.path}: a response is an object or an array. A top-level null or scalar is not JSON on the real API, and the client's response.json() throws on it`,
			)
		}
	}

	checkActionDecisions(route)
	checkExceptions(route)

	const declaredIsImpactRead = isImpactRoute(route)

	if (
		!declaredIsImpactRead &&
		route.kind === undefined &&
		route.unreachable !== undefined
	) {
		throw new Error(
			`[contract] ${route.method} ${route.path}: \`unreachable\` names the confirmations an impact read cannot reach, or the scenarios a route's \`kind\` derives, and this route is neither a GET <target>/impact nor declares a kind (CTL-9)`,
		)
	}

	const declared: ContractRoute = {
		...route,
		mocks: deriveMocks(route as unknown as Parameters<typeof deriveMocks>[0]),
		status: route.status ?? (route.response ? 200 : 204),
		version: route.version ?? 1,
	}

	if (declaredIsImpactRead) {
		checkImpactRead(declared)
	}

	checkFailures(declared)

	// For the architecture document: the operation, never a schema or a mock.
	recordContractRoute(declared)

	return declared
}

/** Each entry of `exceptions` is a catalogue class: it carries its `code`. */
function checkExceptions(
	route: Pick<ContractRoute, 'exceptions' | 'method' | 'path'>,
): void {
	for (const ExceptionClass of route.exceptions ?? []) {
		const hasCode =
			typeof ExceptionClass === 'function' &&
			typeof ExceptionClass.code === 'string'

		if (!hasCode) {
			throw new Error(
				`[contract] ${route.method} ${route.path}: \`exceptions\` lists catalogue classes of @turystack/exceptions, each with its static \`code\` (iamExceptions.roleInUse), never a code or an instance`,
			)
		}
	}
}

/**
 * The libraries a route runs through answer codes of their own, whatever the
 * route declares: the access guards (`access.unauthorized`,
 * `access.forbidden`), the rate limit (`rate_limit.exceeded`), the OAuth flow
 * (`oauth.invalid_grant`), social sign-in, the database, the lock. None is a
 * domain's, so no catalogue of a domain can list it (`ARC-ERR-1`): a mock may
 * answer one undeclared. The Turystack CLI refuses a domain named like one,
 * so a domain's code never starts with one of these. `validation` is not here:
 * its one code is the 400 every route declares.
 */
export const FRAMEWORK_CODE_MODULES: readonly string[] = [
	'access',
	'database',
	'email',
	'file_transfer',
	'http',
	'i18n',
	'idempotency',
	'lock',
	'oauth',
	'rate_limit',
	'resilience',
	'search',
	'social_auth',
	'storage',
]

/**
 * A failure no route declares: a library's own code, or a 5xx with no
 * module — the category code (`INTERNAL_SERVER_ERROR`) the real API can
 * answer on its side on any route. A domain's 5xx (`iam.role_not_found`) is
 * a business code like any other, and is declared.
 */
function isFrameworkFailure(value: ContractFailure): boolean {
	const hasModule = value.code.includes('.')
	const serverSide = value.statusCode >= 500

	if (!hasModule) {
		return serverSide
	}

	const module = value.code.split('.')[0] ?? ''

	return FRAMEWORK_CODE_MODULES.includes(module)
}

/**
 * What is wrong with an error a mock answers: a code the route does not list
 * in `exceptions`, or a listed code at another status. Every route is held to
 * it, one with no `exceptions` included — that declares none. The Design
 * would show an error the API never sends, one the document a client is
 * generated from does not name. `undefined` when it is declared, or when it is
 * a library's code or a 5xx (`isFrameworkFailure`).
 */
export function undeclaredFailure(
	route: ContractRoute,
	value: ContractFailure,
): string | undefined {
	const frameworkFailure = isFrameworkFailure(value)

	if (frameworkFailure) {
		return undefined
	}

	const failures = declaredFailures(route)
	const codes = failures.get(value.statusCode) ?? []
	const isDeclared = codes.includes(value.code)

	if (isDeclared) {
		return undefined
	}

	const declared = [
		...failures,
	]
		.flatMap(([status, statusCodes]) =>
			statusCodes.map((code) => `${status} ${code}`),
		)
		.join(', ')

	return `answers ${value.statusCode} '${value.code}', and the route's \`exceptions\` do not declare it — it declares ${declared}. Add the catalogue class, or answer one of these`
}

/**
 * The mocks of every route fail only with what it declares. A mock that is a
 * function is checked each time it answers, by the server.
 */
function checkFailures(route: ContractRoute): void {
	for (const [scenario, mock] of Object.entries(route.mocks)) {
		const mockIsFailure = isFailure(mock)

		if (!mockIsFailure) {
			continue
		}

		const problem = undeclaredFailure(route, mock)

		if (problem) {
			throw new Error(
				`[contract] ${route.method} ${route.path} › ${scenario} ${problem}`,
			)
		}
	}
}

const IMPACT_VALUES = new Set([
	'none',
	'read',
])

const CAN_VALUES = new Set([
	'guarded',
	'none',
])

/**
 * An action route states its decisions, and no other route states either.
 * Absent is refused rather than defaulted: an action nobody asked about and an
 * action someone decided reaches nothing would read the same, and only the
 * first is a gap (`CTL-9`, `ENT-9`, `ARC-CON-11`). An item's action states
 * `impact` and `can`; a collection's (`orders:bulk-cancel`, `DELETE orders`)
 * states `impact` only — no single record's read could carry its verdict.
 */
function checkActionDecisions(
	route: Pick<ContractRoute, 'can' | 'impact' | 'method' | 'path'>,
): void {
	const where = `[contract] ${route.method} ${route.path}`
	const action = actionOf(route)

	if (!action) {
		if (route.impact !== undefined || route.can !== undefined) {
			throw new Error(
				`${where}: \`impact\` and \`can\` are the decisions of an action route — a custom method (\`orders/{order_id}:cancel\`, \`orders:bulk-cancel\`) or a DELETE — and this route is neither. A business action is a POST custom method (CTL-7): move it there and declare them on it`,
			)
		}

		return
	}

	const missingImpactMessage = `${where}: an action route declares \`impact\` (CTL-9, ARC-CON-11) — 'read' when '${action.key}' reaches more than its target or cannot be undone, so the contract holds GET ${action.target}/impact?action=${action.key}; 'none' when it reaches nothing but its target`

	if (route.impact === undefined) {
		throw new Error(missingImpactMessage)
	}

	const impactIsKnown = IMPACT_VALUES.has(route.impact)

	if (!impactIsKnown) {
		throw new Error(missingImpactMessage)
	}

	if (action.scope === 'collection') {
		if (route.can !== undefined) {
			throw new Error(
				`${where}: \`can\` is the verdict an item's read carries, and '${action.key}' acts on ${action.target}, not on one record — no read could publish can.${action.key}. A rule that refuses it answers as the write's own catalogue error (ENT-9)`,
			)
		}

		return
	}

	const missingCanMessage = `${where}: an action route on an item declares \`can\` (ENT-9) — 'guarded' when a business rule may block '${action.key}', so GET ${action.target} publishes can.${action.key}; 'none' when nothing but permission does`

	if (route.can === undefined) {
		throw new Error(missingCanMessage)
	}

	const canIsKnown = CAN_VALUES.has(route.can)

	if (!canIsKnown) {
		throw new Error(missingCanMessage)
	}
}

/**
 * `GET <target>/impact` answers `ActionImpactSchema` of `@turystack/fields` —
 * by JSON Schema type, exactly — with `200`, names the actions it reads in a
 * required `?action=` enum, and mocks the four confirmations a person
 * validates: `default`, `notice`, `blocked`, `irreversible` (`CTL-9`). One the
 * action never reaches — a removal that is always undone has no
 * `irreversible` — is declared in `unreachable` with its reason instead: a
 * mock of it would show a state the real API never answers (`HRN-44`).
 */
function checkImpactRead(route: ContractRoute): void {
	const where = `[contract] ${route.method} ${route.path}: an impact read`
	const query = impactQueryProblem(route)

	if (query) {
		throw new Error(`${where} ${query} (CTL-9)`)
	}

	const response = impactResponseProblem(route)

	if (response) {
		throw new Error(
			`${where} answers \`ActionImpactSchema()\` of @turystack/fields exactly — action, reversible, notice, impacted, blocking — and its ${response} (CTL-9)`,
		)
	}

	if (route.status !== 200) {
		throw new Error(
			`${where} answers 200, blocked included — a blocked action is an answer, not an error (CTL-9)`,
		)
	}

	const unreachable = route.unreachable ?? {}
	const declared = Object.entries(unreachable)

	for (const [scenario, reason] of declared) {
		const isImpactScenario = (IMPACT_SCENARIOS as readonly string[]).includes(
			scenario,
		)

		if (scenario === 'default' || !isImpactScenario) {
			throw new Error(
				`${where} declares '${scenario}' unreachable, and only notice, blocked or irreversible can be — the default confirmation is the read itself (CTL-9)`,
			)
		}

		const missingReasonMessage = `${where} declares '${scenario}' unreachable with no reason — say why the action never reaches it (CTL-9)`

		if (typeof reason !== 'string') {
			throw new Error(missingReasonMessage)
		}

		const trimmedReason = reason.trim()

		if (trimmedReason === '') {
			throw new Error(missingReasonMessage)
		}

		const isMocked = Object.hasOwn(route.mocks, scenario)

		if (isMocked) {
			throw new Error(
				`${where} mocks '${scenario}' and declares it unreachable — a confirmation is one or the other (CTL-9)`,
			)
		}
	}

	const missing = IMPACT_SCENARIOS.filter((scenario) => {
		const isMocked = Object.hasOwn(route.mocks, scenario)
		const isUnreachable = Object.hasOwn(unreachable, scenario)

		return !isMocked && !isUnreachable
	})

	if (missing.length > 0) {
		throw new Error(
			`${where} mocks the four confirmations a person validates — ${IMPACT_SCENARIOS.join(', ')} — or declares one the action never reaches in \`unreachable\`, with its reason, and has no ${missing.join(', ')} (CTL-9)`,
		)
	}
}

/**
 * What an action route's decisions require of its siblings: `impact: 'read'`
 * needs `GET <target>/impact` with the verb in its enum, and `can: 'guarded'`
 * needs `GET <item>` publishing `can.<verb>` — and, when the collection has a
 * list (`GET orders` beside `GET orders/{order_id}`), each item of its `data`
 * publishing it too — all in the same audience and version, since that is the
 * document the screen reads. Two actions on one
 * target whose verbs key the same (`:markPaid`, `:mark-paid` → `mark_paid`)
 * would share one `?action=` value and one verdict, so they are refused.
 */
function checkActionSiblings(routes: readonly ContractRoute[]): void {
	const find = (audience: string, version: number, path: string) =>
		routes.find(
			(candidate) =>
				candidate.method === 'GET' &&
				candidate.audience === audience &&
				candidate.version === version &&
				candidate.path === path,
		)
	const keyed = new Map<string, string>()

	for (const route of routes) {
		const action = actionOf(route)

		if (!action) {
			continue
		}

		const where = `[contract] ${route.method} /v${route.version}/${route.audience}/${route.path}`
		const slot = `${route.audience} v${route.version} ${action.target} ${action.key}`
		const other = keyed.get(slot)

		if (other !== undefined) {
			throw new Error(
				`${where} and ${other} both key '${action.key}' on ${action.target}, so ?action=${action.key} and can.${action.key} could not tell them apart — spell each verb once (CTL-7)`,
			)
		}

		keyed.set(
			slot,
			`${route.method} /v${route.version}/${route.audience}/${route.path}`,
		)

		if (route.impact === 'read') {
			const read = find(
				route.audience,
				route.version,
				`${action.target}/impact`,
			)

			if (!read) {
				throw new Error(
					`${where} declares impact: 'read', and the contract has no GET ${action.target}/impact on /v${route.version}/${route.audience} — declare it, answering ActionImpactSchema() (CTL-9)`,
				)
			}

			const readActions = impactActions(read)
			const readAcceptsAction = readActions.includes(action.key)

			if (!readAcceptsAction) {
				throw new Error(
					`${where} declares impact: 'read', and GET ${action.target}/impact does not accept ?action=${action.key} — add '${action.key}' to its action enum (CTL-9)`,
				)
			}
		}

		if (route.can === 'guarded') {
			const read = find(route.audience, route.version, action.target)

			if (!read) {
				throw new Error(
					`${where} declares can: 'guarded', and the contract has no GET ${action.target} on /v${route.version}/${route.audience} to publish can.${action.key} — the verdict rides on the item's read (ENT-9)`,
				)
			}

			const problem = verdictProblem(read, action.key)

			if (problem) {
				throw new Error(
					`${where} declares can: 'guarded', and the response of GET ${action.target} ${problem} — extend it with \`can: CanSchema(['${action.key}'])\` of @turystack/fields, filled by the entity's verdicts (ENT-9)`,
				)
			}

			// Every record of the collection's list carries the same verdict, so a
			// row's menu renders the action from the page it already holds (ENT-9).
			const listPath = listPathOf(action.target)
			const list =
				listPath === undefined
					? undefined
					: find(route.audience, route.version, listPath)

			if (list) {
				const listProblem = listVerdictProblem(list, action.key)

				if (listProblem) {
					throw new Error(
						`${where} declares can: 'guarded', and the response of GET ${listPath} ${listProblem} — page the item's response, \`PaginatedResponseSchema(<item with can: CanSchema(['${action.key}'])>)\`, the use-case mapping each row's verdicts from one read over the page (ENT-9)`,
					)
				}
			}
		}
	}
}

/** The scenario each refusal of the access guards answers under. */
const ACCESS_SCENARIOS = {
	401: 'unauthorized',
	403: 'denied',
} as const

/**
 * The route with who may call it, which declares its 401, its 403 and its
 * `security`: its own `access`, else a permission on a signed-in audience and
 * anyone on a public one. The Design gets each refusal the route does not
 * mock already.
 */
function withAudienceAccess(
	route: ContractRoute,
	audiences: ContractAudienceAccess,
): ContractRoute {
	const where = `[contract] ${route.method} /v${route.version}/${route.audience}/${route.path}`
	const audience = Object.hasOwn(audiences, route.audience)
		? audiences[route.audience]
		: undefined

	if (!audience) {
		throw new Error(
			`${where}: \`access\` does not declare the audience '${route.audience}' — hand defineContract the constant AccessModule.register takes as \`audiences\``,
		)
	}

	const audienceAccess = 'public' in audience ? 'public' : 'permission'

	if (audienceAccess === 'public' && (route.access ?? 'public') !== 'public') {
		throw new Error(
			`${where}: access '${route.access}' on the public audience '${route.audience}' — a public audience holds no @ACL and no @Auth()`,
		)
	}

	const access = route.access ?? audienceAccess

	if (access === 'public' && route.optionalAuth) {
		throw new Error(
			`${where}: \`optionalAuth\` on a public route — no guard runs there, so there is no sign-in to make optional (@OptionalAuth() goes with @ACL or @Auth())`,
		)
	}

	const mocks = {
		...route.mocks,
	}
	const denied = mocks.denied

	// A `kind` derives `denied` before the audience is known to be public; a
	// route that declares the refusal itself keeps its own.
	const declaresForbidden = (route.exceptions ?? []).some(
		({ code }) => code === 'access.forbidden',
	)

	if (
		!declaresForbidden &&
		access !== 'permission' &&
		isFailure(denied) &&
		denied.code === 'access.forbidden'
	) {
		delete mocks.denied
	}

	const accessScenarios: string[] = []

	for (const { code, message, statusCode } of ACCESS_REFUSALS[access]) {
		const scenario = ACCESS_SCENARIOS[statusCode]
		const isMocked =
			Object.hasOwn(mocks, scenario) ||
			Object.values(mocks).some((mock) => isFailure(mock) && mock.code === code)

		if (!isMocked) {
			mocks[scenario] = failure(statusCode, code, message)
			accessScenarios.push(scenario)
		}
	}

	return {
		...route,
		access,
		accessScenarios,
		mocks,
	}
}

/**
 * Every route of a repository. Two routes on one operation fail here, and so
 * do two routes of one audience and version that declare one `operationId`:
 * the document, the client's hook and a scenario's tag
 * (`@console.listRoles:empty`) could not tell them apart.
 */
export function defineContract(contract: {
	access?: ContractAudienceAccess
	audiences?: readonly string[]
	document?: ContractDocumentExtension
	locales?: readonly string[]
	requiredActions?: ContractRequiredActions
	routes: readonly ContractRoute[]
	title: string
}): Contract {
	for (const audience of contract.audiences ?? []) {
		const isSegment = /^[a-z][a-z0-9-]*$/u.test(audience)

		if (!isSegment) {
			throw new Error(
				`[contract] audience '${audience}' is no path segment — an audience is served at /api/v{version}/<audience>, lowercase letters, digits and dashes`,
			)
		}
	}

	const seen = new Set<string>()
	const published = new Map<string, string>()

	for (const route of contract.routes) {
		const operation = `${route.method} /v${route.version}/${route.audience}/${route.path}`

		const alreadyDeclared = seen.has(operation)

		if (alreadyDeclared) {
			throw new Error(`[contract] ${operation} is declared twice`)
		}

		seen.add(operation)

		const key = operationKeyOf(route)
		const other = published.get(key)

		if (other !== undefined) {
			throw new Error(
				`[contract] ${other} and ${operation} both declare the operationId ${operationIdOf(route)} on ${route.audience}, so its document, its hook and a scenario tag could not tell them apart — name each by its own intention (CTL-15)`,
			)
		}

		published.set(key, operation)
	}

	const routes = contract.access
		? contract.routes.map((route) =>
				withAudienceAccess(route, contract.access as ContractAudienceAccess),
			)
		: contract.routes

	checkActionSiblings(routes)
	checkComponentNames(routes)

	recordContract(contract)

	return {
		...(contract.access
			? {
					access: contract.access,
				}
			: {}),
		...(contract.audiences
			? {
					audiences: contract.audiences,
				}
			: {}),
		...(contract.document
			? {
					document: contract.document,
				}
			: {}),
		...(contract.locales
			? {
					locales: checkLocales(contract.locales),
				}
			: {}),
		...(contract.requiredActions
			? {
					requiredActions: contract.requiredActions,
				}
			: {}),
		routes,
		title: contract.title,
	}
}

/** Every scenario some route answers, `default` first. */
export function scenariosOf(contract: Contract): string[] {
	const names = new Set(
		contract.routes.flatMap((route) => Object.keys(route.mocks)),
	)

	names.delete('default')

	return [
		'default',
		...[
			...names,
		].sort(),
	]
}

/**
 * The mocks a schema refuses. Run in the repository's own test, so a changed
 * schema fails there instead of on a screen. A mock that is a function depends
 * on its request, so the server checks it each time it answers.
 */
export function verifyContract(contract: Contract): string[] {
	return contract.routes.flatMap((route) =>
		Object.entries(route.mocks).flatMap(([scenario, mock]) => {
			if (typeof mock === 'function') {
				return []
			}

			const mockIsFailure = isFailure(mock)

			if (mockIsFailure) {
				return []
			}

			const where = `${route.method} /${route.audience}/${route.path} › ${scenario}`

			if (!route.response) {
				return mock === undefined || mock === null
					? []
					: [
							`${where}: this route has no response`,
						]
			}

			const result = route.response.safeParse(mock)

			return result.success
				? []
				: [
						`${where}: ${result.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ')}`,
					]
		}),
	)
}
