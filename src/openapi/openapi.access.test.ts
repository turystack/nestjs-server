import 'reflect-metadata'

import {
	All,
	Get,
	Head,
	type INestApplication,
	Module,
	Controller as NestController,
	Post,
	SetMetadata,
	type Type,
	VERSION_NEUTRAL,
	Version,
	VersioningType,
} from '@nestjs/common'
import { NestFactory, RouterModule } from '@nestjs/core'
import { ApiBody, DocumentBuilder, SwaggerModule } from '@nestjs/swagger'
import { describe, expect, it } from 'vitest'

import { accessOfHandler, mayAnswerRequiredAction } from '@/route.access.js'

import { withRouteAccess } from '@/openapi/openapi.access.js'
import {
	forbiddenApiResponse,
	unauthorizedApiResponse,
} from '@/openapi/openapi.errors.js'

// The decorators of `@turystack/nestjs-access`, by the metadata they leave.
class AuthGuard {
	canActivate() {
		return true
	}
}
const Guarded = SetMetadata('__guards__', [
	AuthGuard,
])
const Acl = SetMetadata('access:acl', {
	permission: 'console:role.read',
})
const Public = SetMetadata('access:public', true)
const OptionalAuth = SetMetadata('access:optional-auth', true)
const Allow = (...kinds: string[]) =>
	SetMetadata('access:allow-required-actions', {
		kinds,
	})

class Base {
	@Get('inherited')
	@Acl
	inherited() {}
}

@NestController({
	path: [
		'console/roles',
		'partner/roles',
	],
	version: '1',
})
class RoleController extends Base {
	@Get([
		'/',
		'all',
	])
	@Acl
	list() {}

	@Get('mine')
	@Guarded
	@Public
	mine() {}

	@Get('open')
	@Public
	open() {}

	@Get('visited')
	@Acl
	@OptionalAuth
	visited() {}

	@Get('freed')
	@Acl
	@Allow()
	freed() {}

	@Get('onboarding')
	@Acl
	@Allow('organization_setup')
	onboarding() {}

	@Version([
		'1',
		'2',
	])
	@Get(':role_id/history')
	@Acl
	history() {}

	@Get(':role_id\\:audit')
	@Acl
	audit() {}

	@Get('counts\\:refresh')
	@Acl
	refresh() {}

	@Get('files/*rest')
	@Acl
	files() {}

	@Get('optional{/:id}')
	@Acl
	optional() {}

	@Head('probe')
	@Acl
	probe() {}

	@All('any')
	@Acl
	any() {}

	@Get('organization')
	@SetMetadata('access:acl', {
		permission: 'console:role.read',
		requireOrganization: true,
	})
	organization() {}

	@Get('whole')
	@SetMetadata('access:acl', {
		organizationWide: true,
		permission: 'console:role.read',
		requireOrganization: true,
	})
	whole() {}

	@Post('assign')
	@Acl
	@ApiBody({
		schema: {
			allOf: [
				{
					$ref: '#/components/schemas/Assign',
				},
			],
		},
	})
	assign() {}

	@Post('rename')
	@Acl
	@ApiBody({
		schema: {
			properties: {
				name: {
					type: 'string',
				},
			},
		},
	})
	rename() {}

	@Get('helpers')
	@Acl
	@unauthorizedApiResponse()
	@forbiddenApiResponse()
	helpers() {}

	notARoute() {}
}

@NestController({
	path: 'plain',
	version: VERSION_NEUTRAL,
})
class PlainController {
	@Get()
	@Acl
	read() {}
}

// One handler, two classes: each answers by its own.
class Shared {
	@Get()
	read() {}
}

@Acl
@NestController({
	path: 'shared/held',
	version: '1',
})
class HeldController extends Shared {}

@NestController({
	path: 'shared/open',
	version: '1',
})
class OpenController extends Shared {}

@NestController({
	path: 'nested',
	version: '1',
})
class NestedController {
	@Get()
	@Acl
	read() {}
}

@Module({
	controllers: [
		NestedController,
	],
})
class NestedModule {}

const projectError = (code: string) => () =>
	Object.assign(new Error('Refused'), {
		code,
		statusCode: 403,
	})

async function appOf(
	resolver: unknown,
	hasAccessModule: boolean,
): Promise<INestApplication> {
	@Module({
		controllers: [
			RoleController,
			PlainController,
			HeldController,
			OpenController,
		] as Type[],
		imports: [
			NestedModule,
			RouterModule.register([
				{
					module: NestedModule,
					path: 'prefixed',
				},
			]),
		],
		providers: [
			...(hasAccessModule
				? [
						{
							provide: Symbol('ACCESS_OPTIONS'),
							useValue: {
								organizationRequiredError: projectError(
									'iam.organization_required',
								),
								organizationWideRequiredError: projectError(
									'iam.organization_wide_required',
								),
								workspaceOutOfScopeError: projectError('iam.out_of_scope'),
							},
						},
					]
				: []),
			{
				provide: Symbol('ACCESS_REQUIRED_ACTIONS_RESOLVER'),
				useValue: resolver,
			},
		],
	})
	class AppModule {}

	const app = await NestFactory.create(AppModule, {
		logger: false,
	})
	app.setGlobalPrefix('api')
	app.enableVersioning({
		type: VersioningType.URI,
	})

	return app
}

type Published = {
	responses: Record<
		string,
		{
			content: Record<
				string,
				{
					examples: Record<string, unknown>
				}
			>
			description: string
		}
	>
	security?: unknown
	'x-access'?: string
}

async function publish(
	path: string,
	options: {
		hasAccessModule?: boolean
		method?: string
		resolver?: unknown
		responses?: Record<string, unknown>
	} = {},
) {
	const app = await appOf(
		options.resolver ?? null,
		options.hasAccessModule ?? true,
	)
	const method = options.method ?? 'get'
	const operationIn = (paths: unknown) =>
		(paths as Record<string, Record<string, Published>>)[path]?.[
			method
		] as Published
	const document = withRouteAccess(app, 'api', () => {
		const created = SwaggerModule.createDocument(
			app,
			new DocumentBuilder().build(),
		)
		const operation = operationIn(created.paths)

		created.components = {
			...created.components,
			schemas: {
				Assign: {
					properties: {
						workspace_id: {
							type: 'string',
						},
					},
				},
			},
		}

		if (!operation) {
			throw new Error(Object.keys(created.paths).join('\n'))
		}

		Object.assign(operation.responses, structuredClone(options.responses))

		return created
	})
	const operation = operationIn(document.paths)

	expect(JSON.stringify(document)).not.toContain('x-turystack-handler')

	return {
		access: operation['x-access'],
		codes: (status: number) =>
			Object.values(
				operation.responses[status]?.content['application/json']?.examples ??
					{},
			).map(
				(example) =>
					(
						example as {
							summary: string
						}
					).summary,
			),
		operation,
	}
}

describe('withRouteAccess', () => {
	it.each([
		'/api/v1/console/roles',
		'/api/v1/partner/roles',
		'/api/v1/console/roles/all',
		'/api/v1/console/roles/inherited',
		'/api/v1/console/roles/{role_id}/history',
		'/api/v2/console/roles/{role_id}/history',
		'/api/v1/console/roles/{role_id}:audit',
		'/api/v1/console/roles/counts:refresh',
		'/api/plain',
		'/api/v1/console/roles/files/{rest}',
		'/api/v1/prefixed/nested',
		'/api/v1/shared/held',
		'/api/v1/console/roles/any',
	])('publishes both refusals and security on %s', async (path) => {
		const { access, codes, operation } = await publish(path)

		expect(access).toBe('permission')
		expect(codes(401)).toEqual([
			'access.unauthorized',
		])
		expect(codes(403)).toEqual([
			'access.forbidden',
		])
		expect(operation.security).toEqual([
			{
				bearer: [],
			},
		])
	})

	it('publishes the 401 alone where a session is enough', async () => {
		const { access, codes } = await publish('/api/v1/console/roles/mine', {
			resolver: {},
		})

		expect(access).toBe('session')
		expect(codes(401)).toHaveLength(1)
		expect(codes(403)).toEqual([])
	})

	it('publishes the sign-in as optional where a visitor enters, and keeps the refusals of a credential that is sent', async () => {
		const { access, codes, operation } = await publish(
			'/api/v1/console/roles/visited',
		)

		expect(access).toBe('optional')
		expect(operation.security).toEqual([
			{},
			{
				bearer: [],
			},
		])
		expect(codes(401)).toEqual([
			'access.unauthorized',
		])
		expect(codes(403)).toEqual([
			'access.forbidden',
		])
	})

	it('publishes nothing but the access of a public route', async () => {
		const { access, operation } = await publish('/api/v1/console/roles/open')

		expect(access).toBe('public')
		expect(operation.responses).not.toHaveProperty('401')
		expect(operation.responses).not.toHaveProperty('403')
		expect(operation).not.toHaveProperty('security')
	})

	it('answers by the class of each controller that inherits the handler', async () => {
		expect((await publish('/api/v1/shared/held')).access).toBe('permission')
		expect((await publish('/api/v1/shared/open')).access).toBe('public')
	})

	it('reads a HEAD route', async () => {
		expect(
			(
				await publish('/api/v1/console/roles/probe', {
					method: 'head',
				})
			).access,
		).toBe('permission')
	})

	it("publishes the project's own code where the guard answers it", async () => {
		expect(
			(await publish('/api/v1/console/roles/organization')).codes(403),
		).toEqual([
			'access.forbidden',
			'iam.organization_required',
		])
		expect((await publish('/api/v1/console/roles/whole')).codes(403)).toEqual([
			'access.forbidden',
			'iam.organization_required',
			'iam.organization_wide_required',
		])
	})

	it('publishes the workspace refusal only where the body names a workspace', async () => {
		const post = {
			method: 'post',
		}

		expect(
			(await publish('/api/v1/console/roles/assign', post)).codes(403),
		).toEqual([
			'access.forbidden',
			'iam.out_of_scope',
		])
		expect(
			(await publish('/api/v1/console/roles/rename', post)).codes(403),
		).toEqual([
			'access.forbidden',
		])
	})

	it('says each code once beside the response helpers, never `example` with `examples`', async () => {
		const { codes, operation } = await publish('/api/v1/console/roles/helpers')

		expect(codes(401)).toEqual([
			'access.unauthorized',
		])
		expect(codes(403)).toEqual([
			'access.forbidden',
		])
		expect(
			operation.responses[403]?.content['application/json'],
		).not.toHaveProperty('example')
	})

	it('derives nothing without AccessModule, whatever a guard is named', async () => {
		const { access, operation } = await publish('/api/v1/console/roles/mine', {
			hasAccessModule: false,
		})

		expect(access).toBeUndefined()
		expect(operation).not.toHaveProperty('security')
	})

	it('adds the pending step where the app resolves one and the route is held', async () => {
		const pending = 'access.required_action'
		const codesOf = async (route: string, resolver: unknown) =>
			(
				await publish(`/api/v1/console/roles/${route}`, {
					resolver,
				})
			).codes(403)

		expect(await codesOf('all', {})).toContain(pending)
		expect(await codesOf('onboarding', {})).toContain(pending)
		expect(await codesOf('freed', {})).not.toContain(pending)
		expect(await codesOf('all', null)).not.toContain(pending)
	})

	it("keeps the route's own codes beside the guard's, each once", async () => {
		const { codes, operation } = await publish('/api/v1/console/roles/all', {
			responses: {
				401: {
					content: {
						'application/json': {
							examples: {
								'401-access.unauthorized-1': {
									summary: 'access.unauthorized',
								},
							},
						},
					},
					description: 'Mine',
				},
				403: {
					content: {
						'application/json': {
							examples: {
								'403-iam.out_of_scope-1': {
									summary: 'iam.out_of_scope',
								},
							},
						},
					},
					description: 'Mine',
				},
			},
		})

		expect(codes(401)).toEqual([
			'access.unauthorized',
		])
		expect(codes(403)).toEqual([
			'access.forbidden',
			'iam.out_of_scope',
		])
		expect(operation.responses[403]?.description).toBe('Mine')
	})
})

describe('the access of a handler', () => {
	it('is public without metadata, and holds no pending step', async () => {
		const handler = () => {}

		expect(accessOfHandler(handler, undefined)).toBe('public')
		expect(mayAnswerRequiredAction(handler, undefined)).toBe(false)
	})

	it("is its class's when it states none", async () => {
		class Owner {}
		Guarded(Owner)

		expect(accessOfHandler(() => {}, Owner)).toBe('session')
	})
})
