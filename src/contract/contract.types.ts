import type { z } from 'zod'

import type { RouteAccess } from '@/route.access.js'

import type { RouteExceptionClass } from '@/decorators/route.decorator.js'

export type ContractMethod = 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT'

/**
 * The status a route answers with when it succeeds. `202` is work accepted to
 * run later: it answers the operation (`AsyncOperationSchema` of
 * `@turystack/fields`), never an empty body.
 */
export type ContractStatus = 200 | 201 | 202 | 204

/** An error a mock answers with, in the body every real error carries. */
export type ContractFailure = {
	readonly code: string
	readonly failure: true
	readonly message: string
	/**
	 * The fields the refusal carries beside `code` and `message`, as the real
	 * error's `metadata` reaches the body: `required_actions` on a pending
	 * step, `retry_after`/`retry_at` on a 429.
	 */
	readonly metadata?: Readonly<Record<string, unknown>>
	readonly statusCode: number
}

/** What a mock is handed when it answers. */
export type MockContext<TBody> = {
	body: TBody
	/**
	 * The content locale the real API would read in, out of the contract's
	 * `locales`: `x-locale`, else the best `Accept-Language` match. A Design
	 * has no signed-in person, so nothing ranks between the two. `undefined`
	 * without `locales` or when the request names none of them: answer the
	 * reference text. An i18n field answers already translated — a mock picks
	 * its text by this, as the API does, so no frontend translates it again.
	 */
	locale: string | undefined
	pathParameters: Record<string, string>
	query: Record<string, string>
	/** The scenario this operation answers now: each operation has its own. */
	scenario: string
}

/** What a scenario answers: a value, an error, or a function of the request. */
export type ContractMock<TResponse, TBody> =
	| ContractFailure
	| TResponse
	| ((context: MockContext<TBody>) => ContractFailure | TResponse)

/**
 * What a scenario of `mocks` may be written as: what `ContractMock` answers,
 * or a catalogue class of `@turystack/exceptions`, which answers as the real
 * API does when the use-case throws it — its status, code and message.
 */
export type ContractMockInput<TResponse, TBody> =
	| ContractMock<TResponse, TBody>
	| RouteExceptionClass

/**
 * What a route does, which names the scenarios it answers without writing
 * them: `denied` (the access guard's 403, on every audience but `auth`), on a
 * `list` also `empty` (no rows), and one per declared exception no written
 * mock answers, under its code's name (`iam.slug_taken` → `slug_taken`).
 */
export type ContractKind =
	| 'action'
	| 'create'
	| 'delete'
	| 'list'
	| 'read'
	| 'update'

/**
 * Whether a route runs while a step is pending — the mirror of
 * `@AllowRequiredActions(...)` of `@turystack/nestjs-access` on its handler:
 * `true` for every kind (profile, session, sign-out), or the kinds it serves
 * (`['organization_setup']` on the onboarding). A route that runs whatever is
 * pending never answers `403 access.required_action`, so its document leaves
 * that refusal out.
 */
export type ContractAllowRequiredActions = true | readonly string[]

/**
 * The steps that block a session (`CTL-18`), for the documents: each route of
 * `audiences` answers `403 access.required_action` with `schema` — the
 * project's `RequiredActionsSchema`, a named model — in `required_actions`,
 * unless it declares `allowRequiredActions` covering every kind.
 */
export type ContractRequiredActions = {
	audiences: readonly string[]
	schema: z.ZodType
}

/**
 * Who may call each audience: the constant `AccessModule.register` takes as
 * `audiences`, handed to `defineContract` too, so the guards and the contract
 * read one declaration. A `public` audience requires no session; on any other
 * every route holds a permission, unless the route says otherwise.
 */
export type ContractAudienceAccess = Readonly<
	Record<
		string,
		| {
				readonly public: true
		  }
		| {
				readonly permissions: string
		  }
	>
>

/** A route as `defineRoute` takes it. */
export type ContractRouteInput<
	TResponse extends z.ZodType,
	TBody extends z.ZodType,
> = {
	/**
	 * Who may call it, only when its audience does not say it already: a route
	 * of a signed-in audience is `'permission'` (`@ACL`) without writing it.
	 * `'public'` mirrors `@Public()` there (sign-out), `'session'` a `@Public()`
	 * beside `@Auth()`: a session with no permission, never held by a pending
	 * step. From it the contract declares the 401, the
	 * 403 and `security`.
	 */
	access?: RouteAccess
	/**
	 * `true` on a route a visitor enters too, mirroring `@OptionalAuth()`: the
	 * document's `security` admits no credential and `x-access` is `optional`.
	 * The refusals stay, for a credential that is sent is always checked.
	 */
	optionalAuth?: true
	/**
	 * Runs while a step is pending (`@AllowRequiredActions` on the handler):
	 * `true`, or the kinds it serves. See {@link ContractAllowRequiredActions}.
	 */
	allowRequiredActions?: ContractAllowRequiredActions
	/** The audience is the document: `/api/v1/{audience}/…`. */
	audience: string
	body?: TBody
	/**
	 * Required on an item's action route — a `DELETE` on an item or a `POST`
	 * custom method on one (`orders/{order_id}:cancel`) — and refused on any
	 * other, a collection's action included (`ARC-ERR-9`, `ENT-9`).
	 * `'guarded'`: a business rule may block the action, so the item's `GET`
	 * publishes `can.<verb>`, the verdict the entity's own guard gives.
	 * `'none'`: no rule blocks it beyond permission.
	 */
	can?: ContractCan
	description?: string
	/**
	 * The catalogue errors the route answers with: classes of
	 * `@turystack/exceptions`, as `@Route` takes them. The document publishes
	 * each status with the codes it can carry, so a client knows `iam.role_in_use`
	 * is a 409 of this operation. On every route, declared or not, a mock's
	 * `failure()` answers one of them, the 400 `validation.invalid_payload`
	 * every route can, a library's own code (`access.forbidden`,
	 * `rate_limit.exceeded`) or a 5xx: a route with no `exceptions` answers no
	 * business code.
	 */
	exceptions?: readonly RouteExceptionClass[]
	/** Headers the route requires, as `parameters.headers` declares them. */
	headers?: z.ZodObject<z.ZodRawShape>
	/**
	 * Required on an action route — every custom method (`orders/{order_id}:cancel`,
	 * `orders:bulk-cancel`) and every `DELETE` — and refused on any other
	 * (`CTL-9`, `ARC-CON-11`). `'read'`: the action reaches more than its target
	 * or cannot be undone, so the contract holds `GET <target>/impact` with the
	 * verb in its `?action=` enum. `'none'`: it reaches nothing but its target.
	 */
	impact?: ContractImpact
	/**
	 * The scenarios the route answers without writing them (`ContractKind`).
	 * Absent, the route answers only what `mocks` writes, and its `default`.
	 */
	kind?: ContractKind
	method: ContractMethod
	/**
	 * What the operation is called, in camelCase: the verb of the use-case or
	 * orchestrator it calls and the resource (`revokeInvitation`,
	 * `changeMemberRole`, `listRoles`). Unique per audience and version: the
	 * document publishes it as written, and the client's hook is
	 * `use<OperationId>` (`CTL-15`).
	 */
	operationId: string
	/**
	 * Every endpoint answers `default`: written here, or built from the
	 * response's field examples (nothing, on a route without a response). Any
	 * other key is a scenario the Design can set on this operation alone;
	 * every other operation keeps answering its own. Only what departs from
	 * what the schema and the `kind` derive is written.
	 */
	mocks?: Record<string, ContractMockInput<z.input<TResponse>, z.output<TBody>>>
	/** Path parameters, documented by name. */
	pathParameters?: z.ZodObject<z.ZodRawShape>
	/** As the browser calls it, after the audience: `invitations/{id}:revoke`. */
	path: string
	query?: z.ZodType
	/**
	 * What the Design's state does with the row an action reaches: `true` on
	 * an item's action takes the row out of its list (a session signed out);
	 * on a collection's action, the rows whose fields equal these values leave
	 * it (`{ current: false }`). A `DELETE` on an item removes its row without
	 * saying so.
	 */
	removes?: ContractRemoves
	response?: TResponse
	/** Defaults to 200 with a `response`, 204 without one. */
	status?: ContractStatus
	summary: string
	/** The resource: one OpenAPI tag, singular. */
	tag: string
	/**
	 * On an impact read: a confirmation of the four (`notice`, `blocked`,
	 * `irreversible`) the action can never reach, each with the reason. A
	 * confirmation is mocked or declared here, never both and never neither,
	 * so the decision is never absent and no mock shows a state the API never
	 * answers (`CTL-9`, `HRN-44`). On a route with a `kind`: a scenario the
	 * kind derives that the route never answers (a list that is never empty),
	 * with the reason.
	 */
	unreachable?: ContractUnreachable
	/** The URI version, `/api/v{version}`. Defaults to 1. */
	version?: number
}

/** What an action takes out of the Design's state: its item, or the rows that match. */
export type ContractRemoves = true | Readonly<Record<string, unknown>>

/** The scenarios a route declares out of its reach, each with the reason. */
export type ContractUnreachable = Readonly<Record<string, string>>

/** Whether a business rule may block an action, published as `can.<verb>`. */
export type ContractCan = 'guarded' | 'none'

/** Whether an action's radius is read before it is confirmed. */
export type ContractImpact = 'none' | 'read'

/** A declared route. */
export type ContractRoute = {
	/**
	 * Who may call it: what the route declares, else what its audience does.
	 * Absent until `defineContract` is given `access`.
	 */
	access?: RouteAccess
	/**
	 * The scenarios `defineContract` added for the guards' refusals. The Design
	 * shows them; no test has to reproduce them route by route.
	 */
	accessScenarios?: readonly string[]
	allowRequiredActions?: ContractAllowRequiredActions
	audience: string
	body?: z.ZodType
	can?: ContractCan
	description?: string
	exceptions?: readonly RouteExceptionClass[]
	headers?: z.ZodObject<z.ZodRawShape>
	impact?: ContractImpact
	kind?: ContractKind
	method: ContractMethod
	/** Every scenario it answers, written and derived, `default` included. */
	mocks: Record<string, ContractMock<unknown, never>>
	operationId: string
	/** Whether a visitor enters too (`@OptionalAuth()`). */
	optionalAuth?: true
	pathParameters?: z.ZodObject<z.ZodRawShape>
	path: string
	query?: z.ZodType
	removes?: ContractRemoves
	response?: z.ZodType
	status: ContractStatus
	summary: string
	tag: string
	unreachable?: ContractUnreachable
	version: number
}

/** An audience's OpenAPI document, as `contractDocument` writes it. */
export type ContractDocument = {
	components: {
		schemas: Record<string, unknown>
		securitySchemes?: Record<string, unknown>
	}
	info: {
		title: string
		version: string
	}
	openapi: string
	paths: Record<string, Record<string, Record<string, unknown>>>
	[extension: `x-${string}`]: unknown
}

/** Completes an audience's document ({@link Contract.document}). */
export type ContractDocumentExtension = (
	document: ContractDocument,
	audience: string,
) => ContractDocument

/** A repository's whole contract. */
export type Contract = {
	/** Who may call each audience ({@link ContractAudienceAccess}). */
	access?: ContractAudienceAccess
	/**
	 * Audiences the contract publishes before any route of theirs exists — a
	 * provider's webhooks declared ahead of their routes — so each still has
	 * its document. An audience with routes needs no entry.
	 */
	audiences?: readonly string[]
	/**
	 * The last word on each audience's document: what `contractDocument` wrote
	 * comes in, what is published goes out. For what the routes cannot say — an
	 * extension (`x-…`), the models of a realtime channel. Whoever reads the
	 * document reads this one; an operation it changes is still compared with
	 * the real API's.
	 */
	document?: ContractDocumentExtension
	/**
	 * The app's content locales, as `Server.create` takes them. With them
	 * every operation's document states the optional `x-locale` header (its
	 * `enum` these locales) and `request.locale_unsupported` in its 400.
	 */
	locales?: readonly string[]
	/** The steps that block a session, and the audiences they block. */
	requiredActions?: ContractRequiredActions
	routes: readonly ContractRoute[]
	title: string
}

/** An operation a page called, as `GET /__design` lists it. */
export type ContractDesignOperation = {
	method: ContractMethod
	/**
	 * What a scenario is set on: `<audience>.<operationId>`, since one
	 * operationId may live in several audiences (`console.listOrganizations`).
	 */
	operationId: string
	/** As the browser calls it: `/api/v1/console/members`. */
	path: string
	/** The scenario it answers now. */
	scenario: string
	/** `default` first, then the operation's other mocks. */
	scenarios: string[]
	summary: string
}

/** A page of an app, by pathname, and every operation it called. */
export type ContractDesignPage = {
	operations: ContractDesignOperation[]
	path: string
	/** The page's last full URL: where the Design reloads its iframe. */
	url: string
}

/** What `GET /__design` answers. */
export type ContractDesign = {
	/** The operations moved off `default`, by `<audience>.<operationId>`. */
	active: Record<string, string>
	/** Every app that called the mock, by the origin of its `Referer`. */
	apps: {
		origin: string
		/** Pathname of the page the app's last request came from. */
		page: string
		pages: ContractDesignPage[]
	}[]
	audiences: string[]
	routes: number
	title: string
}

/** Where the mock's fake session sends the browser. */
export type ContractSession = {
	/** The client the sign-in application says is asking. */
	client_id: string
	/** The session's length. Defaults to one hour. */
	expiresInSeconds?: number
	redirect_uri: string
}

export type ServeContractOptions = {
	/** Defaults to loopback, where a Design runs. Passing another host opens it. */
	host?: string
	/** Defaults to `PORT`, which portless hands the process it starts. */
	port?: number
	session?: ContractSession
}

/** One difference between the real API and its contract. */
export type ContractDrift = {
	audience: string
	/** `GET /profile`. */
	operation: string
	problem:
		| 'access'
		| 'body'
		| 'headers'
		| 'media-type'
		| 'missing-in-api'
		| 'missing-in-contract'
		| 'path-parameters'
		| 'query'
		| 'response'
		| 'status'
}
