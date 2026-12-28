import 'reflect-metadata'

import { SetMetadata } from '@nestjs/common'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import {
	clearServerArchitecture,
	contractPathOf,
	describeArchitecture,
	describeServerArchitecture,
} from '@/architecture.js'
import {
	recordContract,
	recordContractRoute,
	recordController,
	recordRouteHandler,
} from '@/architecture.registry.js'

import { defineContract, defineRoute } from '@/contract/contract.define.js'
import { Controller } from '@/decorators/controller.decorator.js'
import { Route } from '@/decorators/route.decorator.js'

const invitation = z.object({
	invitation_id: z.string().meta({
		example: 'inv_1',
	}),
})

function declareRoutes() {
	return [
		defineRoute({
			audience: 'console',
			method: 'GET',
			operationId: 'getInvitation',
			path: 'invitations/{invitation_id}',
			response: invitation,
			summary: 'Get an invitation',
			tag: 'Invitation',
		}),
		defineRoute({
			audience: 'console',
			can: 'none',
			impact: 'none',
			method: 'POST',
			operationId: 'revokeInvitation',
			path: 'invitations/{invitation_id}:revoke',
			summary: 'Revoke an invitation',
			tag: 'Invitation',
		}),
	]
}

function declareController() {
	@Controller({
		prefix: 'console',
		tag: 'Invitation',
	})
	class InvitationConsoleController {
		@SetMetadata('access:acl', {
			permission: 'console:invitation.read',
		})
		@Route({
			description: 'One invitation.',
			method: 'GET',
			path: 'invitations/:invitation_id',
			summary: 'Get an invitation',
		})
		get() {}

		@SetMetadata('access:acl', {
			permission: 'console:invitation.revoke',
		})
		@Route({
			description: 'Revokes it.',
			method: 'POST',
			path: 'invitations/:invitation_id::revoke',
			summary: 'Revoke an invitation',
		})
		revoke() {}

		@SetMetadata('access:public', true)
		@Route({
			description: 'Not in the contract.',
			method: 'GET',
			path: 'invitations/:invitation_id/preview',
			summary: 'Preview an invitation',
		})
		preview() {}
	}
	return InvitationConsoleController
}

describe('server architecture', () => {
	beforeEach(() => {
		clearServerArchitecture()
	})

	afterEach(() => {
		clearServerArchitecture()
	})

	it('has nothing to say before a route', () => {
		expect(describeArchitecture()).toEqual([])
	})

	it('writes a served path the way the contract does', () => {
		expect(contractPathOf('invitations/:invitation_id::revoke')).toBe(
			'invitations/{invitation_id}:revoke',
		)
		expect(contractPathOf('roles/:role_id')).toBe('roles/{role_id}')
		expect(contractPathOf('roles')).toBe('roles')
	})

	it('joins each contract route with the handler serving it and its permission', () => {
		declareRoutes()
		declareController()

		const [section] = describeServerArchitecture()

		expect(section.section).toBe('routes')
		expect(section.source).toBe('@turystack/nestjs-server')
		expect(section.items.map(({ id }) => id)).toEqual([
			'GET /v1/console/invitations/{invitation_id}',
			'GET /v1/console/invitations/{invitation_id}/preview',
			'POST /v1/console/invitations/{invitation_id}:revoke',
		])
		expect(section.items[0]).toEqual({
			audience: 'console',
			authenticated: true,
			contract: true,
			handler: 'InvitationConsoleController.get',
			id: 'GET /v1/console/invitations/{invitation_id}',
			method: 'GET',
			operationId: 'getInvitation',
			path: 'invitations/{invitation_id}',
			permissions: [
				'console:invitation.read',
			],
			public: false,
			served: true,
			summary: 'Get an invitation',
			tag: 'Invitation',
			version: 1,
		})
		expect(section.items[1]).toMatchObject({
			contract: false,
			operationId: 'preview',
			permissions: [],
			public: true,
			served: true,
		})
		expect(section.items[2]).toMatchObject({
			permissions: [
				'console:invitation.revoke',
			],
			served: true,
		})
		expect(section.meta).toEqual({
			openapi: {
				console: {
					document: 'console',
					versions: [
						1,
					],
				},
			},
		})
	})

	it('keeps a contract route nobody serves, with what it cannot know as null', () => {
		const routes = declareRoutes()
		defineContract({
			audiences: [
				'webhooks',
			],
			routes,
			title: 'Acme',
		})

		const [section] = describeArchitecture()

		expect(section.items[0]).toMatchObject({
			authenticated: null,
			contract: true,
			public: null,
			served: false,
		})
		expect(section.meta).toMatchObject({
			contract: {
				audiences: [
					'webhooks',
				],
				title: 'Acme',
			},
			openapi: {
				webhooks: {
					document: 'webhooks',
					versions: [],
				},
			},
		})
	})

	it('reads the audience off the path of a controller with no prefix, every version apart', () => {
		class RoleController {}

		recordController(RoleController, {
			path: '/console/roles',
		})
		for (const version of [
			2,
			undefined,
		]) {
			recordRouteHandler({
				handler: () => undefined,
				method: 'GET',
				owner: RoleController.prototype,
				propertyKey: 'list',
				summary: 'List roles',
				version,
			})
		}

		const [section] = describeArchitecture()

		expect(section.items).toMatchObject([
			{
				audience: 'console',
				handler: 'RoleController.list',
				id: 'GET /v1/console/roles',
				path: 'roles',
			},
			{
				id: 'GET /v2/console/roles',
				version: 2,
			},
		])
		expect(section.meta).toEqual({
			openapi: {
				console: {
					document: 'console',
					versions: [
						1,
						2,
					],
				},
			},
		})
	})

	it('leaves out a route on a class that is no @Controller, and names an anonymous one', () => {
		class PlainController {}
		const anonymous = (() => class {})()

		recordController(anonymous, {})
		for (const owner of [
			PlainController,
			anonymous,
		]) {
			recordRouteHandler({
				handler: () => undefined,
				method: 'GET',
				owner: owner.prototype,
				path: 'health',
				propertyKey: Symbol('check'),
				summary: 'Check',
			})
		}

		expect(describeArchitecture()[0]?.items).toMatchObject([
			{
				audience: '',
				handler: 'Anonymous.Symbol(check)',
				path: 'health',
			},
		])
	})

	it('records a contract and its routes with the first version and no audience by default', () => {
		recordContract({
			title: 'Acme',
		})
		recordContractRoute({
			audience: 'console',
			method: 'GET',
			operationId: 'listRoles',
			path: 'roles',
			summary: 'List roles',
			tag: 'Role',
		})

		const [section] = describeArchitecture()

		expect(section.items[0]).toMatchObject({
			id: 'GET /v1/console/roles',
			version: 1,
		})
		expect(section.meta?.contract).toEqual({
			audiences: [],
			title: 'Acme',
		})
	})

	it('is plain JSON and lives on globalThis', () => {
		declareRoutes()
		declareController()

		const sections = describeArchitecture()

		expect(JSON.parse(JSON.stringify(sections))).toEqual(sections)
		const registry = (
			globalThis as Record<
				symbol,
				| {
						routes: Map<string, unknown>
				  }
				| undefined
			>
		)[Symbol.for('@turystack/nestjs-server:architecture')]
		expect(registry?.routes.size).toBe(2)
	})
})
