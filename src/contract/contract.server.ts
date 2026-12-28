import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from 'node:http'

import { LOCALE_HEADER, resolveRequestLocale } from '@/locale.js'

import { isFailure, undeclaredFailure } from '@/contract/contract.define.js'
import {
	audiencesOf,
	contractDocument,
	operationKeyOf,
} from '@/contract/contract.document.js'
import { createDesignState } from '@/contract/contract.state.js'
import type {
	Contract,
	ContractDesign,
	ContractDesignOperation,
	ContractFailure,
	ContractRoute,
	MockContext,
	ServeContractOptions,
} from '@/contract/contract.types.js'
import { LOCALE_UNSUPPORTED_CODE } from '@/openapi/openapi.locale.js'
import { stripBlacklist } from '@/transforms/response-blacklist.transform.js'
import { createZodValidationException } from '@/transforms/zod.transform.js'

const AUTH = '/api/v1/auth'
const DEFAULT_SESSION_SECONDS = 3600

type Compiled = {
	matcher: RegExp
	names: string[]
	operationId: string
	route: ContractRoute
	/** `default` first, then the route's other mocks in order. */
	scenarios: string[]
}

type AnsweredPage = {
	data: unknown[]
	meta: {
		limit: number
		mode: 'page'
		page: number
		total_items: number
		total_pages: number
	}
}

function isAnsweredPage(value: unknown): value is AnsweredPage {
	const envelope = value as Partial<AnsweredPage> | null

	return (
		typeof envelope === 'object' &&
		envelope !== null &&
		Array.isArray(envelope.data) &&
		envelope.meta?.mode === 'page'
	)
}

/** The page a request asks for, when its query reads one in page mode. */
function requestedPageOf(query: unknown):
	| {
			limit: number
			page: number
	  }
	| undefined {
	const pagination = (
		query as {
			pagination?: {
				limit?: unknown
				mode?: unknown
				page?: unknown
			}
		} | null
	)?.pagination
	const isPage =
		pagination?.mode === 'page' &&
		typeof pagination.limit === 'number' &&
		typeof pagination.page === 'number'

	return isPage
		? {
				limit: pagination.limit as number,
				page: pagination.page as number,
			}
		: undefined
}

/**
 * A page-mode list answered as the page the request asked for: a mock holds
 * every row of its list, so the Design pages them the way the real API does —
 * the size and the page asked, the total of every row — and a "rows per page"
 * changes what the screen shows, there as on a stage.
 */
function pagedAnswer(value: unknown, query: unknown): unknown {
	const requested = requestedPageOf(query)

	if (!(requested && isAnsweredPage(value))) {
		return value
	}

	const total = value.data.length
	const start = (requested.page - 1) * requested.limit

	return {
		...value,
		data: value.data.slice(start, start + requested.limit),
		meta: {
			...value.meta,
			limit: requested.limit,
			page: requested.page,
			total_items: total,
			total_pages: Math.ceil(total / requested.limit),
		},
	}
}

function compile(route: ContractRoute): Compiled {
	const names: string[] = []
	const source = `/api/v${route.version}/${route.audience}/${route.path}`
		.replaceAll(/[.*+?^$()|[\]\\]/g, '\\$&')
		.replaceAll(/\{(\w+)\}/g, (_, name: string) => {
			names.push(name)

			return '([^/:]+)'
		})

	return {
		matcher: new RegExp(`^${source}$`),
		names,
		operationId: operationKeyOf(route),
		route,
		scenarios: [
			'default',
			...Object.keys(route.mocks)
				.filter((scenario) => scenario !== 'default')
				.sort(),
		],
	}
}

/** The page of an app that called the mock: the operations it called, in order. */
type PageRecord = {
	operationIds: Set<string>
	/** The page's last full URL, query included: where its iframe reloads. */
	url: string
}

/** An app, by origin: every page that called the mock, and the last one. */
type AppRecord = {
	/** Pathname of the page the last request came from. */
	page: string
	pages: Map<string, PageRecord>
}

/**
 * The page a request came from, read from its `Referer`. A frontend served
 * with the browser's default policy (`strict-origin-when-cross-origin`) sends
 * only its origin to another origin, so every request lands on `/`; the Vite
 * dev server of a frontend answers with `Referrer-Policy:
 * no-referrer-when-downgrade` so the path comes too. Nothing outside a local
 * origin is recorded.
 */
function pageOf(request: IncomingMessage): URL | undefined {
	const referer = request.headers.referer

	if (!referer) {
		return undefined
	}

	try {
		const url = new URL(referer)

		const isLocal = isLocalOrigin(url.origin)

		return isLocal ? url : undefined
	} catch {
		return undefined
	}
}

function readBody(request: IncomingMessage): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = []

		request.on('data', (chunk: Buffer) => chunks.push(chunk))
		request.on('error', reject)
		request.on('end', () => {
			const text = Buffer.concat(chunks).toString('utf8')

			try {
				resolve(text === '' ? undefined : JSON.parse(text))
			} catch {
				resolve(undefined)
			}
		})
	})
}

function send(response: ServerResponse, status: number, body?: unknown): void {
	if (body === undefined) {
		response.writeHead(status).end()

		return
	}

	// Before the head: a value that cannot be serialized still gets an answer.
	const text = JSON.stringify(body)

	response
		.writeHead(status, {
			'content-type': 'application/json',
		})
		.end(text)
}

/**
 * The origins a Design is opened from. Credentials are allowed, so a page on any
 * other origin must not be able to read the answers.
 */
function isLocalOrigin(origin: string): boolean {
	try {
		const { hostname } = new URL(origin)
		const isLocalhostSubdomain = hostname.endsWith('.localhost')

		return (
			hostname === 'localhost' ||
			isLocalhostSubdomain ||
			hostname === '127.0.0.1'
		)
	} catch {
		return false
	}
}

/** A path, query or body that does not fit: the 400 the real route answers. */
function sendInvalid(response: ServerResponse, error: unknown): void {
	send(response, 400, createZodValidationException(error).getResponse())
}

/** The wait a mocked 429 says when its scenario wrote none: a minute from now. */
const MOCK_RETRY_AFTER_SECONDS = 60

function sendFailure(response: ServerResponse, value: ContractFailure): void {
	const metadata = value.metadata ?? {}
	// Every 429 says when to try again (`RetryAfterException`); a mock has no clock, so the instant is counted now.
	const isTooMany = value.statusCode === 429
	const retryAfter =
		typeof metadata.retry_after === 'number'
			? metadata.retry_after
			: MOCK_RETRY_AFTER_SECONDS
	const wait = isTooMany
		? {
				retry_after: retryAfter,
				retry_at: new Date(Date.now() + retryAfter * 1000).toISOString(),
			}
		: {}

	send(response, value.statusCode, {
		...metadata,
		...wait,
		code: value.code,
		message: value.message,
		status_code: value.statusCode,
	})
}

/** The exchange the frontend does on its own: it only ever reads `expires_at`. */
function answerSession(
	url: URL,
	response: ServerResponse,
	options: ServeContractOptions,
): boolean {
	const session = options.session

	if (!session) {
		return false
	}

	const path = url.pathname

	if (path === `${AUTH}/authorize`) {
		const target = new URL(
			url.searchParams.get('redirect_uri') ?? session.redirect_uri,
		)

		target.searchParams.set('code', 'design')
		response
			.writeHead(302, {
				location: target.toString(),
			})
			.end()

		return true
	}

	if (path === `${AUTH}/transaction`) {
		send(response, 200, {
			client_id: session.client_id,
			redirect_uri: session.redirect_uri,
		})

		return true
	}

	if (path === `${AUTH}/token` || path === `${AUTH}/refresh`) {
		send(response, 200, {
			expires_at:
				Date.now() +
				(session.expiresInSeconds ?? DEFAULT_SESSION_SECONDS) * 1000,
		})

		return true
	}

	return false
}

/**
 * The API a Design runs on: same paths, same documents, answers from the mocks.
 *
 * Node's own server, with no Nest, no database and nothing to migrate, so an
 * agent can change a route and the iframe shows it on the next load. Local by
 * default: it binds to loopback, and only local origins read its answers.
 */
export function serveContract(
	contract: Contract,
	options: ServeContractOptions,
): Promise<Server> {
	const compiled = contract.routes.map(compile)
	const byOperation = new Map(
		compiled.map((entry) => [
			entry.operationId,
			entry,
		]),
	)
	const audiences = audiencesOf(contract)
	/** Only the operations moved off `default`: a reset empties it. */
	const scenarioByOperation = new Map<string, string>()
	const apps = new Map<string, AppRecord>()
	const state = createDesignState(contract.routes)

	const scenarioOf = (operationId: string) =>
		scenarioByOperation.get(operationId) ?? 'default'

	/**
	 * A page's operations are every operation a request with that page in its
	 * `Referer` called, ever: a query the frontend still holds in its cache is
	 * not called again on a revisit, and would vanish from a list that only
	 * kept the requests since the last navigation. The pathname is the page,
	 * so a filter in the query string is still the same page.
	 */
	const record = (request: IncomingMessage, operationId: string) => {
		const url = pageOf(request)

		if (!url) {
			return
		}

		const app = apps.get(url.origin) ?? {
			page: url.pathname,
			pages: new Map<string, PageRecord>(),
		}
		const page = app.pages.get(url.pathname) ?? {
			operationIds: new Set<string>(),
			url: url.href,
		}

		page.url = url.href
		page.operationIds.add(operationId)
		app.pages.set(url.pathname, page)
		app.page = url.pathname
		apps.set(url.origin, app)
	}

	const operationOf = (operationId: string): ContractDesignOperation => {
		const { route, scenarios } = byOperation.get(operationId) as Compiled

		return {
			method: route.method,
			operationId,
			path: `/api/v${route.version}/${route.audience}/${route.path}`,
			scenario: scenarioOf(operationId),
			scenarios,
			summary: route.summary,
		}
	}

	const design = (): ContractDesign => ({
		active: Object.fromEntries(scenarioByOperation),
		apps: [
			...apps,
		].map(([origin, app]) => ({
			origin,
			page: app.page,
			pages: [
				...app.pages,
			].map(([path, page]) => ({
				operations: [
					...page.operationIds,
				].map(operationOf),
				path,
				url: page.url,
			})),
		})),
		audiences,
		routes: contract.routes.length,
		title: contract.title,
	})

	const answerControl = async (
		url: URL,
		request: IncomingMessage,
		response: ServerResponse,
	) => {
		if (url.pathname === '/__design' && request.method === 'GET') {
			send(response, 200, design())

			return true
		}

		if (url.pathname === '/__design/reset' && request.method === 'POST') {
			state.reset()
			scenarioByOperation.clear()
			send(response, 204)

			return true
		}

		if (url.pathname === '/__design/scenario' && request.method === 'POST') {
			const wanted = (await readBody(request)) as
				| {
						operationId?: unknown
						scenario?: unknown
				  }
				| undefined
			const operation =
				typeof wanted?.operationId === 'string'
					? byOperation.get(wanted.operationId)
					: undefined

			if (!operation) {
				send(response, 400, {
					code: 'contract.unknown_operation',
					message: `Send { operationId, scenario }: ${String(wanted?.operationId)} is not an operation of the contract`,
					status_code: 400,
				})

				return true
			}

			const scenario = wanted?.scenario

			const answerUnknownScenario = () => {
				send(response, 400, {
					code: 'contract.unknown_scenario',
					message: `Scenarios of ${operation.operationId}: ${operation.scenarios.join(', ')}`,
					status_code: 400,
				})

				return true
			}

			if (typeof scenario !== 'string') {
				return answerUnknownScenario()
			}

			const isKnownScenario = operation.scenarios.includes(scenario)

			if (!isKnownScenario) {
				return answerUnknownScenario()
			}

			if (scenario === 'default') {
				scenarioByOperation.delete(operation.operationId)
			} else {
				scenarioByOperation.set(operation.operationId, scenario)
			}

			state.forget(operation.route)

			send(response, 204)

			return true
		}

		return false
	}

	const answerRoute = async (
		url: URL,
		request: IncomingMessage,
		response: ServerResponse,
	) => {
		const documented = /^\/api\/v1\/([^/]+)\/openapi$/.exec(url.pathname)

		const documentedAudience = documented?.[1]

		if (documentedAudience) {
			const isKnownAudience = audiences.includes(documentedAudience)

			if (isKnownAudience) {
				send(response, 200, contractDocument(contract, documentedAudience))

				return
			}
		}

		const requested = contract.locales
			? resolveRequestLocale(request.headers, contract.locales)
			: {}

		// The 400 the real API answers before any route (correlation.middleware).
		if ('refused' in requested) {
			send(response, 400, {
				code: LOCALE_UNSUPPORTED_CODE,
				locales: contract.locales,
				message: `The ${LOCALE_HEADER} header names a language this API does not serve.`,
				status_code: 400,
			})

			return
		}

		for (const { matcher, names, operationId, route } of compiled) {
			const match = matcher.exec(url.pathname)

			if (!match || route.method !== request.method) {
				continue
			}

			record(request, operationId)

			const pathParameters = Object.fromEntries(
				names.map((name, index) => [
					name,
					decodeURIComponent(match[index + 1] ?? ''),
				]),
			)
			const query = Object.fromEntries(url.searchParams)
			// `fields` is the projection every real route accepts.
			const { fields: _, ...declared } = query
			const parsedQuery = route.query?.safeParse(declared)
			const invalid =
				route.pathParameters?.safeParse(pathParameters).error ??
				parsedQuery?.error

			if (invalid) {
				sendInvalid(response, invalid)

				return
			}

			const body = route.body?.safeParse(await readBody(request))

			if (body && !body.success) {
				sendInvalid(response, body.error)

				return
			}

			const scenario = scenarioOf(operationId)
			const context: MockContext<unknown> = {
				body: body?.data,
				locale: requested.locale ?? requested.accepted,
				pathParameters,
				query,
				scenario,
			}
			const mock = route.mocks[scenario]
			const answered =
				typeof mock === 'function'
					? (mock as (context: MockContext<unknown>) => unknown)(context)
					: mock

			const valueIsFailure = isFailure(answered)
			const value = valueIsFailure
				? answered
				: state.answer(route, {
						body: body?.data,
						concretePath: url.pathname.slice(
							`/api/v${route.version}/${route.audience}/`.length,
						),
						pathParameters,
						value: answered,
					})

			if (valueIsFailure) {
				const problem = undeclaredFailure(route, answered)

				if (problem) {
					send(response, 500, {
						code: 'contract.undeclared_failure',
						message: `${route.method} ${url.pathname} › ${scenario} ${problem}`,
						status_code: 500,
					})

					return
				}

				sendFailure(response, answered)

				return
			}

			if (!route.response) {
				send(response, route.status)

				return
			}

			const parsed = route.response.safeParse(value)

			if (!parsed.success) {
				send(response, 500, {
					code: 'contract.invalid_mock',
					message: `${route.method} ${url.pathname} › ${scenario}: ${parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ')}`,
					status_code: 500,
				})

				return
			}

			// What the real API's blacklist leaves, so the Design shows the same.
			send(
				response,
				route.status,
				stripBlacklist(pagedAnswer(parsed.data, parsedQuery?.data)),
			)

			return
		}

		send(response, 404, {
			code: 'contract.unknown_route',
			message: `${request.method} ${url.pathname} is not in the contract`,
			status_code: 404,
		})
	}

	const server = createServer((request, response) => {
		const origin = request.headers.origin

		if (origin) {
			response.setHeader('vary', 'origin')
		}

		if (origin) {
			const isLocal = isLocalOrigin(origin)

			if (isLocal) {
				response.setHeader('access-control-allow-origin', origin)
				response.setHeader('access-control-allow-credentials', 'true')
			}
		}

		if (request.method === 'OPTIONS') {
			response.setHeader(
				'access-control-allow-headers',
				request.headers['access-control-request-headers'] ?? '*',
			)
			response.setHeader(
				'access-control-allow-methods',
				'DELETE, GET, OPTIONS, PATCH, POST, PUT',
			)
			send(response, 204)

			return
		}

		void (async () => {
			// Inside: a target that is no URL (`//`) is a failed request, not a crash.
			const url = new URL(request.url ?? '/', 'http://design.local')

			const answeredControl = await answerControl(url, request, response)

			if (answeredControl) {
				return
			}

			const answeredSession = answerSession(url, response, options)

			if (answeredSession) {
				return
			}

			await answerRoute(url, request, response)
		})().catch((error: unknown) => {
			send(response, 500, {
				code: 'contract.mock_failed',
				message: error instanceof Error ? error.message : String(error),
				status_code: 500,
			})
		})
	})

	return new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(
			options.port ?? Number(process.env.PORT),
			options.host ?? '127.0.0.1',
			() => {
				resolve(server)
			},
		)
	})
}
