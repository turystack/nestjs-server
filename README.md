<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/nestjs-server</h1>
  <p>Starts a NestJS API with OpenAPI, Zod validation, one error format and an access log.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/nestjs-server"><img src="https://img.shields.io/npm/v/@turystack/nestjs-server" alt="npm version" /></a>
    <a href="https://github.com/turystack/nestjs-server/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/nestjs-server/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/nestjs-server/actions/workflows/tests.yml"><img src="https://github.com/turystack/nestjs-server/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/nestjs-server/actions/workflows/build.yml"><img src="https://github.com/turystack/nestjs-server/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/nestjs-server/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/nestjs-server/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/nestjs-server">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/nestjs-server">npm</a> ·
    <a href="https://github.com/turystack/nestjs-server/issues">Issues</a>
  </p>
</div>

## What it solves

NestJS bootstrap factory with Swagger/OpenAPI, Scalar reference, Zod validation, and response transforms.

- **One route decorator:** `@Route` takes the Zod schemas that validate the request and write the OpenAPI document.
- **One error body:** `{ status_code, code, message }`, whatever was thrown.
- **One access line per request**, with the template of the route and never the raw URL.
- **A contract before the code:** routes can be declared and mocked ahead of their controllers.
- **A shutdown that waits** for the requests in flight.

## Installation

```bash
pnpm add @turystack/nestjs-server
```

### Peer dependencies

The host application provides these:

```bash
pnpm add @nestjs/common @nestjs/core @nestjs/swagger @scalar/nestjs-api-reference @turystack/nestjs-config express nestjs-zod reflect-metadata rxjs zod
```

Optional — install only the ones whose feature you use:

```bash
pnpm add @turystack/nestjs-context @turystack/nestjs-logger
```

## Example

```ts
import { Module } from '@nestjs/common'
import { Controller, Route, Server } from '@turystack/nestjs-server'
import { z } from 'zod'

@Controller({ path: 'orders', tag: 'Order', version: '1' })
class OrderController {
  @Route({
    description: 'How many orders the store has.',
    method: 'GET',
    path: '',
    responses: { 200: z.object({ total: z.number() }) },
    summary: 'Count the orders',
  })
  count() {
    return { total: 0 }
  }
}

@Module({ controllers: [OrderController] })
class AppModule {}

await Server.create(AppModule, {
  description: 'The API of Acme',
  port: 3000,
  title: 'Acme',
})
```

## Errors and logs

`Server.create` installs `AppErrorTransform` and the [access log](#access-log). Every error body is `{ status_code, code, message, ...metadata }`; the wire is snake_case, envelope and metadata included (`resource_id`). Nest's own `statusCode` (a bare `NotFoundException`) leaves as `status_code` too, every other top-level key of an `HttpException` body is renamed (`retryAfter` → `retry_after`), and Nest's reason phrase `error` is dropped. A body the parser refuses answers its own 4xx, never 500: over the limit is `413 PAYLOAD_TOO_LARGE`, a bad charset or encoding `415 UNSUPPORTED_MEDIA_TYPE`, logged at `warn` without the stack. A Zod failure answers `validation.invalid_payload` with `errors[]`, each item carrying the issue's stable code (a custom issue's `params.code`, else Zod's) and a non-empty `message`.

The log line of an `AppError` carries `code`, `status_code`, `name`, `request_id` and the error's plain fields, keyed snake_case (`table`, `client`, `key`): log fields are snake_case like the body (roadmap 08). It also carries the `metadata` whole, under the `metadata` key: what the body answered beside the envelope (`iam.already_registered` logs `metadata.email`). An empty `metadata` writes no key. A `cause` that is a fixed code (`ECONNREFUSED`, `23505`) or a plain object is written as it is; an error as cause writes its name, and its `code` as `cause_code`. Free text with no key — an error's message, a sentence as cause — is left out and its kind written instead (`TypeError`, `string`), as is the class name of an instance (a socket, an SDK's config): the redact masks a secret by its key, never inside a sentence.

The line goes through the redact: `LoggerService`'s, or `createRedactor()` when only the package is installed. The redact masks secrets (`password`, `token`, `card_number`) at any depth, `metadata` included, and leaves everything else as it is, contact fields (`email`, `phone`) included. With `@turystack/nestjs-logger` not installed at all, nothing masks the line, secrets included.

An `HttpException` is logged the same way when it says more than the access line: a body beyond the envelope (the `errors[]` of `validation.invalid_payload`), under `metadata`; a message of its own (`Order ord-1 not found`, not Nest's `Not Found`); or a status from 500 up, always, with the stack. A message that is a list goes under `metadata.message`, the line's `message` being the `code`. Nest's router 404 (`Cannot GET /raw/path`) quotes the raw URL and is never logged. A bare one below 500 (`new NotFoundException()`) is left to the access line.

| Error | Level |
|---|---|
| 500 and up | `error`, with the stack |
| 500 and up, already logged by its library (`markLogged`: the `http request` line of `nestjs-http`, `message failed` and `notification failed` of `nestjs-notifications`) | not logged again; with `metadata`, a line without the stack that carries it (the library's line does not) |
| below 500 | `warn`, no stack — through `Server.create`, only when the error has plain fields or `metadata`: the [access line](#access-log) already says its `code` |
| `access.unauthorized` (an expired token, every request) | `debug` |

With `LoggerModule` the line goes through `LoggerService`: masked by its redact, `request_id` from the request context. Without it Nest's console logger prints the line, masked by `createRedactor()` of `@turystack/nestjs-logger` when the package is installed, `request_id` read from the `x-correlation-id` the response echoes.

An `AppError` whose `metadata.retry_after` is a whole number of seconds — `retryAfter(30)` of `@turystack/exceptions`, which also writes `retry_at` — answers the `Retry-After` header too (`Retry-After: 30`), beside the body's `retry_after`/`retry_at`. `Server.create` exposes the header to a cross-origin client.

## Access log

`Server.create` writes one line per request, always on — there is no option to turn it off. It is written when the response finishes, or when the client closes the connection first:

```json
{"level":"info","message":"http access","timestamp":"…","service":"api","request_id":"01J…","organization_id":"01J…","actor_id":"01J…","context":"Http","method":"GET","route":"/api/v1/console/organizations/:organization_id/members","status_code":200,"duration_milliseconds":12,"ip_address":"203.0.113.7","user_agent":"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) …"}
```

- `route` is the template the request matched, never its URL: no parameter from the path, no query string. A secret rides in either under any name (`/invites/:code`, `/reset/:reset_key`, `?code=` of an OAuth callback, a `{*path}` wildcard), and the redact masks only the keys it knows. A request no route answered — an unknown path, or a body the parser refused before routing — is `route: "(unmatched)"` (`UNMATCHED_ROUTE`): the factory marks the requests Nest's not-found handler answers, since a middleware applied with `forRoutes('{*path}')` is an Express route whose path would otherwise stay on them. The OpenAPI document and the reference UI, which the factory mounts itself, are logged by their fixed path.
- `request_id`, `actor_id` and `organization_id` come from the request context (`@turystack/nestjs-context`): the actor is the one the access guard attached, read when the line is written. An anonymous request has none of the two.
- An error adds `code`, the one its body carried (`validation.invalid_payload`, `NOT_FOUND`, `iam.slug_taken`).
- A client that went away writes `status_code: 499` (`CLIENT_CLOSED_REQUEST`) and `aborted: true`.
- Level by status: `info` for 2xx and 3xx, `warn` for 4xx (499 too), `error` for 5xx (`accessLogLevel`).
- `GET /health` is not logged (`ACCESS_LOG_SKIPPED_PATHS`): the load balancer polls it every few seconds.
- `ip_address` is the client's IP as Express resolves it (`request.ip`): `Server.create` sets `trust proxy` to one hop, so it is the last `x-forwarded-for` entry — the address the proxy in front of the app saw — not a hop the client wrote before it. That holds only when exactly one proxy that appends `x-forwarded-for` sits in front: with none (direct access, local dev) the client writes the value; with two (a CDN before the gateway) it is the CDN's address. `user_agent` is the `user-agent` header as sent, cut at 512 characters (`USER_AGENT_MAX_LENGTH`); Node keeps the first of a repeated one. Both are read when the request arrives — an aborted line has them too — and each is left out when the request has none.
- One source for the client's IP: `clientIpOf(request)` (that `request.ip`). The access line's `ip_address` and the `ip` that `@Request()` hands a handler both read it, so they always agree. A leading `x-forwarded-for` entry the client forged never reaches either; without the header it is the socket's address, and `@Request()` gives `null` when there is none.
- Never read into the line: a body, any other header, the raw path or its parameters, the query string. The body is the filter's to log, by what the error answered. The line goes through the same redact as every other.

The access line is the summary, `AppErrorTransform`'s line the detail. Each error is counted once, on the access line (`filter message = "http access" and status_code >= 500`):

| Request | Access line | `Exceptions` line |
|---|---|---|
| 2xx, 3xx | `info` | — |
| `HttpException` below 500 with only the envelope and Nest's own message (`new NotFoundException()`) | `warn`, with `code` | — |
| `HttpException` below 500 with more (a validation 400 and its `errors[]`, a message of its own) | `warn`, with `code` | `warn`: the message, the rest under `metadata` |
| `AppError` below 500, no plain fields nor `metadata` (a bare `new NotFoundError(…)`) | `warn`, with `code` | — |
| `AppError` below 500 with plain fields or `metadata` (`lock.not_acquired` and its `key`, `iam.already_registered` and its `email`) | `warn`, with `code` | `warn`: the fields and the `metadata` |
| A body the parser refused | `warn`, `(unmatched)` | `warn`: the parser's `type` |
| 500 and up | `error`, with `code` | `error`: the stack (unless its library already logged it; then only its `metadata`, if it has one) |

Both lines share the `request_id`. A project adds no request-logging middleware of its own: it would log every request twice.

## The request context

With `@turystack/nestjs-context` installed, `Server.create` opens one context per request: the correlation id (`x-correlation-id`, else generated), the trace id, the locale and — read as the access log reads them — the origin address (`ipAddress`, `request.ip` behind the one trusted proxy hop) and the `user-agent` (`userAgent`, cut at 512). Authentication adds who acts (`@turystack/nestjs-access`); every event the request publishes carries all of it in its actor block (`@turystack/nestjs-events`), which an audit trail writes.

## Route contracts and their mocks

`@turystack/nestjs-server/contract` holds the routes a Design answers from (`serveContract`) and the API is compared against (`diffContract`). A route writes only what departs from what its schemas already say:

- **`default`** is built from the response schema: each field's `.meta({ example })`, an ISO string turned into a `Date` where the field is `z.date()`, an array holding one item built the same way (or the array its own `example` declares), an optional field without an example left out, a nullable one `null`. A `{ data, meta }` page is made to agree with its rows (`total_items`, one page, the query's default `limit`). A route without a response answers nothing. A response whose examples build nothing that fits it is refused, asking for an `example` or a written mock.
- **`kind`** — `'list' | 'read' | 'create' | 'update' | 'delete' | 'action'`, each accepted on its own method — derives the standard scenarios: `denied` (the access guard's `403 access.forbidden`) on every route that asks for a permission — read from the contract's `access` (below), or, without it, on every audience but `auth`; on a `list`, `empty` (no rows); and one scenario per declared exception no written mock answers, named after its code (`iam.slug_taken` → `slug_taken`). `unreachable: { empty: 'the shipped roles are always listed' }` leaves out one the route never answers, with its reason. An impact read declares no kind: its four confirmations stay written or declared unreachable.
- **`status`** — `200`, `201`, `202` or `204`; by default `200` with a `response` and `204` without. A `204` refuses a `response`, and a `202` requires one: work accepted to run later answers the operation it started (`AsyncOperationSchema()` of `@turystack/fields`: id, status, poll link), never an empty body. `@Route({ responses: { 202: schema } })` answers `202 Accepted` and enforces the schema like a `200`/`201`.
- **A catalogue class is a mock**: `mocks: { error: iamExceptions.roleUnavailable }` answers the status, code and message the real API sends when the use-case throws it.

What is written wins over what is derived, scenario by scenario, and what is derived is held to the same rules: every mock fits its schema (`verifyContract`), fails only with declared codes, and each scenario is a tag an E2E reproduces (`scenarioTags`). `defineRoute` refuses what repeats the derivation: a written `default` the examples build (`default: undefined` on a route with no response included), a written scenario the kind derives with the same status and code, and a `failure(…)` written for a declared exception at its own status — write the class.

```ts
defineRoute({
  audience: 'console',
  exceptions: [iamExceptions.singleWorkspaceOrganization, iamExceptions.slugTaken],
  kind: 'update',
  method: 'PATCH',
  mocks: {
    default: ({ body, store }) => ({ ...stored(store), ...body }),
    error: iamExceptions.singleWorkspaceOrganization,
  },
  path: 'organizations/{organization_id}',
  pathParameters: organizationPathParameters,
  response: organizationResponse,
  summary: 'Update the organization',
  tag: 'Organization',
})
// scenarios: default · denied (derived) · error · slug_taken (derived)
```

### Audiences declared ahead of their routes

`defineContract` assembles the routes, and the audiences are the ones they serve: `audiencesOf(contract)` lists them, and `contractDocument(contract, audience)` writes each one's OpenAPI document. A surface that exists before any route of it — a provider's webhooks, declared now and served later — is named in `audiences`, so it still has its document (with no operation) and the E2E setup still compares it with what the API publishes:

```ts
export const contract = defineContract({
  audiences: ['webhooks'],
  routes: [...profileConsoleRoutes, ...sessionConsoleRoutes],
  title: brand.name,
})

audiencesOf(contract) // ['console', 'webhooks']
```

An audience in the list is a path segment — lowercase letters, digits and dashes — or the contract refuses to load. One that already has routes needs no entry, and listing it changes nothing.

### Who may call a route: 401, 403 and `security`

No route writes the refusals of the access guard. The contract receives the same `audiences` object `AccessModule.register` guards by, and each route's come from it:

```ts
export const contract = defineContract({
  access: AUDIENCE_ACCESS, // the object AccessModule.register({ audiences }) receives
  routes: [...],
  title: brand.name,
})
```

| The route | Guard | Document |
| --- | --- | --- |
| of a signed-in audience (the default) | `@ACL` | `401 access.unauthorized` · `403 access.forbidden`, and `access.required_action` where `requiredActions` applies · `security` |
| `access: 'session'` | `@Public()` beside `@Auth()` | `401 access.unauthorized` · `security` |
| `access: 'public'`, or of a `public: true` audience | `@Public()` alone | none of them |
| `optionalAuth: true`, beside any of the first two | `@OptionalAuth()` | the same refusals · `security: [{}, { bearer: [] }]` · `x-access: optional` |

- A route writes `access` only when it differs from its audience — a sign-out, a session with no permission.
- The codes a route declares in `exceptions` are added to the guard's, each once.
- A public route has no 401: no guard runs, so an invalid token is never read. A route under `@OptionalAuth()` has one, declared below.
- The Design serves both as the scenarios `unauthorized` and `denied`. They ask for no E2E test per route: `scenarioTags` leaves out what only `access` adds.
- `Server.create` publishes the same from the decorators the guards run by, plus `x-access` and `x-required-actions`, and `diffContract` compares the two: a route guarded one way and declared another, or held by a pending step on one side only, is the drift `access`. An audience `requiredActions` does not name is not judged on the step. `gate:route-access` reports it before the API runs.
- Routes a library mounts (`storageRoutes`, `notificationRoutes`) follow the same rule, with nothing to write.

- The contract cannot see `@ACL(key, { requireOrganization, organizationWide })`, nor a body naming a `workspace_id` out of the session's: when `AccessModule` answers those with a project's own error, the route lists it in `exceptions`. The API's document adds the first two by itself; `diffContract` does not compare them.

Without `access` nothing is derived, and `diffContract` reports `access` on every guarded route.

### The published document: `document`

`defineContract({ document })` has the last word on each audience's document, for
what the routes cannot say. `contractDocument`, the contract server and
`diffContract` all read what it returns:

```ts
defineContract({
  document: (document, audience) =>
    audience === 'console' ? { ...document, 'x-topics': TOPICS } : document,
  routes,
  title: 'Acme',
})
```

### The impact of an action, with closed lists

`ActionImpactSchema` of `@turystack/fields` leaves `kind` and `notice` as open
strings. `defineActionImpact` closes both: `kind` is one of `kinds`, and every
notice carries a `notice_code`, null together with it.

```ts
export const actionImpact = defineActionImpact({
  kinds: ['invoice', 'membership'],
  notices: {
    getOrderImpact: { cancel: { notice: 'order.cancel_without_refund' } },
  },
})

defineContract({ routes: routes.map(actionImpact.route), title: 'Acme' })
```

`notices` goes `operationId` → `?action=` → scenario → code
(`<audience>.<operationId>` answers first). `actionImpact.route` puts the schema
and the codes on every `GET <target>/impact`; `actionImpact.answer` is the
response of its controller, which refuses a notice with no code.

### Refusals that carry more than `Exception`

Every error status is published as `Exception` narrowed to the codes the route declares. Two refusals carry fields of their own and are named models, so the generated client reads them from a type:

- every `429` is `RetryAfterException` — `Exception` with `retry_after` (whole seconds) and `retry_at` (the instant), what `retryAfter()` of `@turystack/exceptions` writes;
- `403 access.required_action` is `RequiredActionException` — `Exception` with `required_actions`, the project's list of pending steps (`CTL-18`).

A pending step blocks every authenticated route of the audiences it applies to, except those that run while it is pending (`@AllowRequiredActions` on the handler). The contract states both, so each other route of those audiences publishes the refusal:

```ts
export const contract = defineContract({
  requiredActions: {
    audiences: ['console', 'management'],
    schema: organizationRequiredActionsSchema, // RequiredActionsSchema([…], { id: 'OrganizationRequiredActions' })
  },
  routes: [...],
  title: brand.name,
})

defineRoute({ allowRequiredActions: true, audience: 'console', path: 'profile', … })                      // never refused
defineRoute({ allowRequiredActions: ['organization_setup'], audience: 'console', path: 'organization:complete-setup', … }) // refused only by another kind
```

A route can also list `RequiredActionError` in `exceptions` to publish the refusal on its own.

### OpenAPI 3.1

`contractDocument` and the document `Server.create` publishes both declare `openapi: '3.1.0'` (`OPENAPI_VERSION`): their schemas are what `z.toJSONSchema` writes, JSON Schema 2020-12, which 3.1 adopts and a 3.0 validator refuses. Each schema is written one way, whichever Zod produced it:

- a nullable field lists `null` among its types — `{ type: ['string', 'null'] }` — and a nullable enum lists `null` among its values too;
- a nullable `$ref`, or a nullable union of several shapes, is an `anyOf` with a `{ type: 'null' }` branch, with `default`, `description`, `deprecated`, `example(s)`, `readOnly`, `title` and `writeOnly` kept outside it, on the field;
- a nullable **array item** is that `anyOf` too, never a type list: Kubb 4 drops the `| null` of `items: { type: ['string', 'null'] }` from the TypeScript type and keeps it from the `anyOf` (`(string | null)[]`);
- an exclusive bound is a number — `{ exclusiveMinimum: 0 }` —, never 3.0's `true` beside `minimum`;
- `.meta({ examples })` stays a JSON Schema `examples` list; `.meta({ example })` stays too;
- 3.0's `nullable` is never written. Kubb (4 and 5), `@turystack/openapi-sdk` and Molda read nullability from the type list or the `null` branch.

No `jsonSchemaDialect` is written: 3.1's default dialect is 2020-12 with the OpenAPI vocabulary (`discriminator`, `example`). `isNullableSchema(schema)` tells whether a published schema accepts `null`, in any of these spellings.

### One component name per document

A schema with `.meta({ id: 'Product' })` is the component `Product`, `$ref`'d wherever it sits. The name holds **inside one document** — one audience's, one project's — so two audiences may each have their own `Product`, each with its shape, with no prefix in the id:

```ts
// console
const ProductSchema = z.object({ name: z.string(), product_id: z.string() }).meta({ id: 'Product' })
// backoffice
const ProductSchema = z.object({ name: z.string(), organization_id: z.string(), product_id: z.string() }).meta({ id: 'Product' })
```

`GET /api/v1/console/openapi` publishes the first as `Product`, `GET /api/v1/backoffice/openapi` the second as `Product`, and so do `contractDocument(contract, 'console')` and `contractDocument(contract, 'backoffice')`.

Inside one document an id still names one schema. The same schema repeated is taken; a second, different shape under the same id is refused, naming where:

- **the contract** — `defineContract` checks each audience apart, when it is defined: `[openapi] two different schemas publish the component 'Product' … — in the audience 'console', at GET /v1/console/archived-products/{product_id}`;
- **the server** — a `@Route` does not know its audience when it is decorated (the class's `@Controller` runs after it), so every shape is kept until the documents are assembled, and `Server.create` refuses, before it listens, a project whose document reaches two: `… the component 'Product' in Console API — … (shape 1: GET /api/v1/console/products/{product_id}; shape 2: GET /api/v1/console/archived-products/{product_id})`. An app without `projects` has one document, so there the check spans the whole app.

Two shapes are told apart by everything they reach: two `Product`s with the same fields whose `ProductStatus` differs are two shapes.

The combined document — every audience in one, at `/{globalPrefix}` (Swagger UI) and `/{globalPrefix}-json` when the app has `projects` — cannot hold two `Product`s, so there, and only there, each shape of an id with several is named after the projects that reach it: `ConsoleProduct`, `BackofficeProduct` (`ConsoleManagementProduct` for a shape two projects share; a name another id already holds gets a number). An id with one shape keeps its name. The helpers are exported for a tool that cuts documents itself: `filterDocumentByPrefix` (one project's document, ids published, the check included), `publishComponentNames(document, name)` and `qualifyComponentNames(document, projects, prefixes)`.

## Shutdown

`Server.create` handles `SIGTERM` and `SIGINT` once. It drains, then closes:

1. `GET /health` answers `503 { status: 'draining' }`, and the server stops accepting connections. Every response from then on carries `Connection: close`.
2. The requests in flight finish, up to `shutdownTimeoutMilliseconds` (default 25000, below the 30 seconds ECS waits before `SIGKILL`). Past it, their connections are closed.
3. `app.close()` runs the modules' destroy and shutdown hooks: the database pool, the Redis client and the event publisher close after the last response, never under it.
4. The process exits: `0` when every request was answered, `1` on a timeout or a failed close.

Nest's `enableShutdownHooks` is not called: it runs the destroy hooks before it closes the server. A project reads the timeout from `SHUTDOWN_TIMEOUT_MILLISECONDS` (`envSchema` of `@turystack/nestjs-config`).

## Architecture

`defineRoute`, `defineContract`, `@Controller` and `@Route` also record, for
the project's architecture document, every operation the app declares — its
audience, method, path, version, operationId, summary and tag — joined, by the
operation (`GET /v1/console/roles`), with the handler serving it, its `@ACL`
permission and its `@Public()` (read off the method by the metadata keys of
`@turystack/nestjs-access`). Each audience's OpenAPI document stays the
detail; `meta.openapi` names the documents the section refers to.

```ts
import { describeArchitecture } from '@turystack/nestjs-server/architecture'

describeArchitecture() // [{ section: 'routes', items: [{ id: 'GET /v1/console/roles', permissions: ['console:role.read'], … }] }]
```

Only what the app imports when it boots is recorded: a controller or a route
contract no module imports stays out. `defineContract` is usually imported only
by the OpenAPI and Design scripts — when it runs, its title and declared
audiences go into `meta`. A contract route nobody serves is listed with
`served: false`; a `@Route` outside the contract with `contract: false`. The
record lives on `globalThis` (`Symbol.for('@turystack/nestjs-server:architecture')`).

## Documentation

Options, API reference and examples:

**https://tury.dev/libs/nestjs-server**

## Development

```bash
pnpm install
pnpm typecheck
pnpm check
pnpm test
pnpm build
```

## License

[MIT](https://github.com/turystack/nestjs-server/blob/main/LICENSE) © Turystack
