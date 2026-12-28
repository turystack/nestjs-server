import { Logger, VersioningType } from '@nestjs/common'
import { ModulesContainer, NestFactory } from '@nestjs/core'
import {
	DocumentBuilder,
	type OpenAPIObject,
	SwaggerModule,
} from '@nestjs/swagger'
import { apiReference } from '@scalar/nestjs-api-reference'
import { ConfigService } from '@turystack/nestjs-config'
import type { NextFunction, Request, Response } from 'express'
import { json } from 'express'

// Nest/Swagger metadata keys — inlined because their home modules are not
// exported subpaths under nodenext resolution.
const API_EXTRA_MODELS_METADATA = 'swagger/apiExtraModels'
const PATH_METADATA = 'path'

import {
	createAccessLogMiddleware,
	markingUnmatched,
} from '@/access-log.middleware.js'
import { loadDefaultRedactor, resolveAppLogger } from '@/app-logger.js'
import { createCorrelationMiddleware } from '@/correlation.middleware.js'
import { findInstance } from '@/find-instance.js'
import {
	DEFAULT_SHUTDOWN_TIMEOUT_MILLISECONDS,
	ServerShutdown,
	SHUTDOWN_SIGNALS,
} from '@/server.shutdown.js'
import type { ApiProject, ServerOptionsInput } from '@/server.types.js'

import { withRouteAccess } from '@/openapi/openapi.access.js'
import {
	BEARER_SCHEME,
	EXCEPTION_SCHEMA_NAME,
	registerExceptionComponentSchema,
} from '@/openapi/openapi.errors.js'
import { withLocaleHeader } from '@/openapi/openapi.locale.js'
import {
	createOpenApiDocument,
	filterDocumentByPrefix,
	OPENAPI_VERSION,
	publishComponentNames,
	qualifyComponentNames,
} from '@/openapi/openapi.utils.js'
import { AppErrorTransform } from '@/transforms/app-error.transform.js'
import { ResponseBlacklistTransform } from '@/transforms/response-blacklist.transform.js'
import { ResponseFieldsTransform } from '@/transforms/response-fields.transform.js'
import { ZodValidationTransform } from '@/transforms/zod.transform.js'

const DEFAULT_SCALAR_CSS = `
	.open-api-client-button { display: none !important; }
  .agent-button-container { display: none !important; }
	.scalar-mcp-layer-link { display: none !important; }
	.scalar-card-checkbox { display: none !important; }
	.flex.gap-1.5 { display: none !important; }
  a[href="https://www.scalar.com"] { display: none !important; }
	button.bg-sidebar-b-search.text-sidebar-c-2 { display: none !important; }
	div:has(> .badge) { display: none !important; }
`

type Module = new (...constructorArguments: unknown[]) => unknown

type ServerApp = Awaited<ReturnType<typeof NestFactory.create>>

/**
 * HTTP server factory.
 *
 * Bootstraps a NestJS application with global prefix, URI versioning,
 * Zod validation, raw body capture, Swagger/OpenAPI docs, health check,
 * an optional Scalar API reference UI, and a graceful shutdown on SIGTERM
 * and SIGINT.
 *
 * @example
 * ```ts
 * import { Server } from '@turystack/nestjs-server'
 * import { AppModule } from './app.module'
 *
 * Server.create(AppModule, (config) => ({
 *   port: config.get('PORT'),
 *   title: 'My API',
 *   description: 'My API description',
 * }))
 * ```
 */
export const Server = {
	/**
	 * Creates and starts the HTTP server.
	 *
	 * Endpoints configured automatically:
	 * - `GET /health` — health check; 503 once a shutdown started
	 * - `GET /<prefix>/openapi` — OpenAPI JSON
	 * - `GET /<prefix>/reference` — API reference UI (when `docs` is provided)
	 *
	 * @param module - The root NestJS module.
	 * @param options - Server configuration or a typed config factory.
	 * @returns The NestJS application instance.
	 */
	async create(module: Module, options: ServerOptionsInput) {
		// Buffered until the app logger is known, so the bootstrap lines go out
		// through it rather than as plain text before it.
		const app = await NestFactory.create(module, {
			bufferLogs: true,
		})
		const logger = await resolveAppLogger(app)

		if (logger) {
			app.useLogger(logger)
		}

		// Flushed as soon as the logger is known, whichever it is: a buffer
		// left attached keeps every later line — a failed `listen`, a throwing
		// `onModuleInit` — in memory, and a boot that fails never prints it.
		app.flushLogs()

		try {
			return await start(app, options, logger !== undefined)
		} catch (error) {
			// Nest logs a failed `listen` but not a throwing `onModuleInit`: the
			// boot's own line makes sure either reaches the log group, as JSON,
			// before the rejection ends the process. The console logger is left
			// alone — the rejection already prints there.
			logger?.fatal?.(
				'Server failed to start',
				{
					error,
				},
				'Server',
			)
			throw error
		}
	},
}

/**
 * Everything after the logger is in place: the app, configured and listening.
 * `appLogger` says whether Nest's lines go through `@turystack/nestjs-logger`.
 */
async function start(
	app: ServerApp,
	options: ServerOptionsInput,
	appLogger: boolean,
) {
	const resolvedOptions =
		typeof options === 'function' ? options(resolveConfig(app)) : options
	const {
		port,
		title,
		description,
		version = '1.0',
		globalPrefix = 'api',
		healthMessage = `${title} is running`,
		docs,
		projects,
		interceptors = [],
		cors,
		locales,
		shutdownTimeoutMilliseconds = DEFAULT_SHUTDOWN_TIMEOUT_MILLISECONDS,
	} = resolvedOptions

	app.getHttpAdapter().getInstance().set('trust proxy', 1)

	// First of all: every request is counted, so a drain knows when the last
	// one was answered.
	const shutdown = new ServerShutdown(
		app.getHttpServer(),
		shutdownTimeoutMilliseconds,
	)

	app.use(shutdown.requestTracker)

	// Registered before anything else: everything downstream has to run
	// inside the scope, including the body parser and the global filters.
	const correlation = await createCorrelationMiddleware(undefined, {
		...(locales && {
			locales,
		}),
	})

	if (correlation) {
		app.use(correlation)
	}

	// Inside the scope, before the body parser and the router: every request
	// but /health leaves one line, a refused body and an unknown path too.
	const redact = appLogger ? undefined : await loadDefaultRedactor()
	const fixedPaths = new Set<string>()

	app.use(
		await createAccessLogMiddleware({
			appLogger,
			fixedPaths,
			redact,
		}),
	)

	// Nest installs its not-found handler when it starts listening; marked, the
	// access line writes the placeholder instead of the path of a middleware
	// route the request crossed on its way there.
	const httpAdapter = app.getHttpAdapter()
	const setNotFoundHandler = httpAdapter.setNotFoundHandler?.bind(httpAdapter)

	if (setNotFoundHandler) {
		httpAdapter.setNotFoundHandler = (handler, prefix) =>
			setNotFoundHandler(
				markingUnmatched(handler as (...parameters: never[]) => unknown),
				prefix,
			)
	}

	app.enableCors(
		cors
			? {
					credentials: true,
					// A cross-origin client reads only safelisted headers; without
					// this a 429's wait never reaches it.
					exposedHeaders: [
						'Retry-After',
					],
					origin: cors.origins,
				}
			: {},
	)
	app.setGlobalPrefix(globalPrefix)
	app.enableVersioning({
		type: VersioningType.URI,
	})
	app.useGlobalPipes(new ZodValidationTransform())
	app.useGlobalInterceptors(
		...interceptors,
		new ResponseBlacklistTransform(),
		new ResponseFieldsTransform(),
	)
	// Without the app logger, Nest's console prints the error lines: they are
	// masked here with the logger's defaults when the package is installed.
	app.useGlobalFilters(
		new AppErrorTransform(
			appLogger
				? {
						accessLog: true,
						appLogger,
					}
				: {
						accessLog: true,
						redact,
					},
		),
	)

	const parseJson = json({
		verify: (request: Request, _: Response, rawBody: Buffer) => {
			;(
				request as Request & {
					rawBody: Buffer
				}
			).rawBody = rawBody
		},
	})

	// A body that is not JSON goes on with no body and its raw bytes: the
	// route decides — its body schema answers the catalogue's 400, and a
	// signed webhook, which reads the raw body before the body, answers 401.
	app.use((request: Request, response: Response, next: NextFunction) => {
		parseJson(request, response, (error?: unknown) => {
			if (isJsonParseFailure(error)) {
				request.body = undefined
				next()

				return
			}

			next(error)
		})
	})

	const config = new DocumentBuilder()
		.setOpenAPIVersion(OPENAPI_VERSION)
		.setTitle(title)
		.setDescription(description)
		.setVersion(version)
		.addBearerAuth(BEARER_SCHEME)
		.build()

	registerExceptionComponentSchema()
	// With locales, every operation states the `x-locale` header the
	// correlation middleware reads and the 400 it answers to an unserved one.
	const document = withLocaleHeader(
		createOpenApiDocument(
			// Each route's 401, 403 and `security`, off the decorators its guards read.
			withRouteAccess(app, globalPrefix, () =>
				withoutSwaggerDuplicateDtoLogs(() =>
					SwaggerModule.createDocument(app, config),
				),
			),
		),
		locales,
	)

	const allPrefixes = (projects ?? [])
		.map((project) => project.prefix)
		.filter((prefix): prefix is string => !!prefix)
	// Each project's document names its component schemas by their ids, and
	// an id with two shapes in one of them throws here, before the server
	// listens. Two projects may each have their own `Product`: the combined
	// document Swagger serves names each shape after its projects.
	const projectDocuments = projects?.length
		? projectDocumentsOf(app, document, projects, allPrefixes)
		: []
	const servedDocument = projects?.length
		? qualifyComponentNames(document, projects, allPrefixes)
		: publishComponentNames(document, title)

	SwaggerModule.setup(globalPrefix, app, servedDocument)

	const http = app.getHttpAdapter().getInstance()

	// Readiness: a draining task answers 503, so the registry stops routing to
	// it while the requests it already has finish.
	http.get('/health', (_: Request, response: Response) => {
		if (shutdown.draining) {
			response.status(503).send({
				message: healthMessage,
				status: 'draining',
			})

			return
		}

		response.status(200).send({
			message: healthMessage,
			status: 'up',
		})
	})

	if (projects?.length) {
		for (const { document: projectDoc, project } of projectDocuments) {
			const basePath = project.prefix
				? `/${globalPrefix}/v1/${project.prefix}`
				: `/${globalPrefix}/v1`

			fixedPaths.add(`${basePath}/openapi`)

			http.use(`${basePath}/openapi`, (_: Request, response: Response) => {
				response.status(200).send(projectDoc)
			})

			if (docs) {
				const customCss: string = [
					DEFAULT_SCALAR_CSS,
					docs.customCss,
				]
					.filter(Boolean)
					.join('\n')

				fixedPaths.add(`${basePath}/reference`)
				http.use(
					`${basePath}/reference`,
					apiReference({
						customCss,
						documentDownloadType: 'none',
						favicon: docs.favicon,
						pageTitle: project.title,
						showDeveloperTools: 'never',
						theme: project.theme ?? docs.theme ?? 'moon',
						title: project.title,
						url: `${basePath}/openapi`,
					}),
				)
			}
		}
	} else {
		fixedPaths.add(`/${globalPrefix}/openapi`)
		http.use(`/${globalPrefix}/openapi`, (_: Request, response: Response) => {
			response.status(200).send(servedDocument)
		})

		if (docs) {
			const customCss: string = [
				DEFAULT_SCALAR_CSS,
				docs.customCss,
			]
				.filter(Boolean)
				.join('\n')

			fixedPaths.add(`/${globalPrefix}/reference`)
			http.use(
				`/${globalPrefix}/reference`,
				apiReference({
					customCss,
					documentDownloadType: 'none',
					favicon: docs.favicon,
					pageTitle: resolvedOptions.title,
					showDeveloperTools: 'never',
					theme: docs.theme ?? 'moon',
					title: resolvedOptions.title,
					url: `/${globalPrefix}-json`,
				}),
			)
		}
	}

	await app.listen(port)

	listenForShutdownSignals(app, shutdown)

	return app
}

/**
 * Each project's document, cut from the whole app's: its paths, the models its
 * controllers register (`@Controller({ schemas })`) and the component schemas
 * it reaches, each under its id ({@link filterDocumentByPrefix}).
 *
 * @throws when one project reaches two different schemas under one id.
 */
function projectDocumentsOf(
	app: ServerApp,
	document: OpenAPIObject,
	projects: readonly ApiProject[],
	allPrefixes: string[],
): {
	document: OpenAPIObject
	project: ApiProject
}[] {
	const extraSchemasByPrefix = new Map<string, Set<string>>()
	const modulesContainer = app.get(ModulesContainer)

	for (const module of modulesContainer.values()) {
		for (const controller of module.controllers.values()) {
			const metatype = controller.metatype
			if (!metatype) {
				continue
			}

			const extraModels = Reflect.getMetadata(
				API_EXTRA_MODELS_METADATA,
				metatype,
			) as
				| Array<{
						name: string
				  }>
				| undefined

			if (!extraModels?.length) {
				continue
			}

			const pathMetadata = Reflect.getMetadata(PATH_METADATA, metatype) as
				| string
				| string[]
				| undefined
			const pathMetadataIsList = Array.isArray(pathMetadata)
			const controllerPath = pathMetadataIsList ? pathMetadata[0] : pathMetadata
			if (!controllerPath) {
				continue
			}

			const matchedPrefix =
				allPrefixes.find((prefix) => {
					const isUnderPrefix = controllerPath.startsWith(`${prefix}/`)

					return controllerPath === prefix || isUnderPrefix
				}) ?? ''
			const hasPrefixEntry = extraSchemasByPrefix.has(matchedPrefix)

			if (!hasPrefixEntry) {
				extraSchemasByPrefix.set(matchedPrefix, new Set())
			}
			const set = extraSchemasByPrefix.get(matchedPrefix)
			for (const model of extraModels) {
				set?.add(model.name)
			}
		}
	}

	return projects.map((project) => ({
		document: filterDocumentByPrefix(document, project, allPrefixes, [
			EXCEPTION_SCHEMA_NAME,
			...(extraSchemasByPrefix.get(project.prefix ?? '') ?? []),
		]),
		project,
	}))
}

/**
 * SIGTERM (ECS stopping the task) or SIGINT: drain the HTTP server, then
 * `app.close()` — the modules' destroy and shutdown hooks close the database
 * pool, quit Redis and flush the publisher once no request can still use
 * them — and exit. Nest's own `enableShutdownHooks` is not used: it runs the
 * destroy hooks before it closes the server, so a request in flight would
 * lose its connections.
 *
 * Handled once: the listeners are removed when the signal arrives, so a
 * second one gets the default action and stops the process at once. They
 * are removed as well when the app is closed any other way.
 */
function listenForShutdownSignals(
	app: ServerApp,
	shutdown: ServerShutdown,
): void {
	const logger = new Logger('Server')
	const httpServer = app.getHttpServer()
	const removeListeners = () => {
		for (const signal of SHUTDOWN_SIGNALS) {
			process.removeListener(signal, onSignal)
		}
	}
	const stop = async (signal: NodeJS.Signals) => {
		logger.log(`Shutdown started (${signal})`, {
			in_flight_requests: shutdown.inFlight,
		})

		const drained = await shutdown.drain()

		if (drained.outcome === 'timed-out') {
			logger.warn('Shutdown timed out before every request was answered', {
				abandoned_requests: drained.abandonedRequests,
			})
		}

		try {
			await app.close()
			logger.log('Shutdown complete')
		} catch (error) {
			logger.error('Shutdown failed to close the application', {
				error,
			})
			process.exitCode = 1
		}

		if (drained.outcome === 'timed-out') {
			process.exitCode = 1
		}

		process.exit()
	}
	const onSignal = (signal: NodeJS.Signals) => {
		removeListeners()
		void stop(signal)
	}

	for (const signal of SHUTDOWN_SIGNALS) {
		process.once(signal, onSignal)
	}

	httpServer.once('close', removeListeners)
}

/**
 * The `ConfigService` the `(config) => options` form is called with. Looked up
 * in the module graph, not with `app.get`, whose failure — `ConfigModule` not
 * registered — exits the process before the boot can say why.
 */
function resolveConfig(app: ServerApp): ConfigService {
	const config = findInstance(app, ConfigService)

	if (!config) {
		throw new Error(
			'[Server] The (config) => options form needs the ConfigService: register ConfigModule.register({ schema }) in the root module, or pass the options as a plain object.',
		)
	}

	return config
}

function withoutSwaggerDuplicateDtoLogs<T>(factory: () => T): T {
	const originalError = Logger.error

	Logger.error = ((message: unknown, ...optionalParameters: unknown[]) => {
		if (typeof message === 'string') {
			const isDuplicateDtoLog = message.startsWith('Duplicate DTO detected:')

			if (isDuplicateDtoLog) {
				return
			}
		}

		originalError.call(Logger, message, ...optionalParameters)
	}) as typeof Logger.error

	try {
		return factory()
	} finally {
		Logger.error = originalError
	}
}

/** The error body-parser hands on for a body that is not valid JSON. */
function isJsonParseFailure(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(
			error as {
				type?: unknown
			}
		).type === 'entity.parse.failed'
	)
}
