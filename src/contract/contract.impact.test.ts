import { ActionImpactSchema } from '@turystack/fields'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'

import type { ContractRoute, MockContext } from '@/contract/contract.types.js'
import {
	contractDocument,
	defineActionImpact,
	defineContract,
	defineRoute,
	failure,
	verifyContract,
} from '@/contract/index.js'

const closed = defineActionImpact({
	example: {
		action: 'archive',
		kind: 'membership',
		notice: 'Members lose access.',
		notice_code: 'plan.members_lose_access',
	},
	kinds: [
		'invoice',
		'membership',
	],
	notices: {
		'backoffice.getPlanImpact': {
			archive: {
				notice: 'plan.archived_by_support',
			},
		},
		getPlanImpact: {
			archive: {
				default: 'plan.members_lose_access',
				notice: 'plan.nobody_is_reached',
			},
			delete: {
				later: 'plan.delete_is_final',
			},
		},
	},
})

const impactOf = (patch: Record<string, unknown> = {}) => ({
	action: 'archive',
	blocking: [],
	impacted: [],
	notice: null as string | null,
	reversible: true,
	...patch,
})

const read = (
	mocks: Record<string, unknown>,
	patch: Partial<ContractRoute> = {},
): ContractRoute =>
	({
		audience: 'console',
		method: 'GET',
		mocks,
		operationId: 'getPlanImpact',
		path: 'plans/{plan_id}/impact',
		response: ActionImpactSchema(),
		status: 200,
		summary: 'Read',
		tag: 'Plan',
		version: 1,
		...patch,
	}) as ContractRoute

const withNotice = (action = 'archive') =>
	impactOf({
		action,
		notice: 'Something happens.',
	})

describe('defineActionImpact', () => {
	it('closes the kind and keeps what the open schema refuses', () => {
		const reached = (kind: string, count = 1) =>
			closed.schema.safeParse(
				impactOf({
					impacted: [
						{
							count,
							kind,
							sample: [
								{
									id: 'inv_1',
									label: 'July',
								},
							],
						},
					],
					notice_code: null,
				}),
			).success

		expect(reached('invoice')).toBe(true)
		expect(reached('anything_else')).toBe(false)
		// A count below its sample: the open schema's own rule.
		expect(reached('invoice', 0)).toBe(false)
	})

	it('answers a controller with a null code when there is no notice, and refuses a notice without one', () => {
		expect(closed.answer.parse(impactOf())).toMatchObject({
			notice_code: null,
		})
		expect(closed.answer.safeParse(withNotice()).success).toBe(false)
		expect(closed.answer.safeParse(null).success).toBe(false)
		expect(
			closed.answer.safeParse({
				...withNotice(),
				notice_code: 'plan.members_lose_access',
			}).success,
		).toBe(true)
		expect(
			closed.answer.safeParse({
				...withNotice(),
				notice_code: 'plan.unknown',
			}).success,
		).toBe(false)
	})

	it('writes in each mock the code of its scenario', () => {
		const { mocks, response } = closed.route(
			read({
				built: (_context: MockContext<never>) => withNotice('delete'),
				default: withNotice(),
				none: impactOf(),
				notice: withNotice(),
				refused: failure(409, 'plan.in_use', 'In use.'),
			}),
		)

		expect(response).toBe(closed.schema)
		expect(mocks.default).toHaveProperty(
			'notice_code',
			'plan.members_lose_access',
		)
		expect(mocks.notice).toHaveProperty('notice_code', 'plan.nobody_is_reached')
		expect(mocks.none).toHaveProperty('notice_code', null)
		expect(mocks.refused).not.toHaveProperty('notice_code')
		// The action has one code alone: it is every scenario's.
		expect(
			(mocks.built as (context: MockContext<never>) => unknown)(
				{} as MockContext<never>,
			),
		).toHaveProperty('notice_code', 'plan.delete_is_final')
	})

	it("reads the audience's own notices first", () => {
		const { mocks } = closed.route(
			read(
				{
					default: withNotice(),
				},
				{
					audience: 'backoffice',
				},
			),
		)

		expect(mocks.default).toHaveProperty(
			'notice_code',
			'plan.archived_by_support',
		)
	})

	it('leaves a notice with no code for verifyContract to name', () => {
		const contract = {
			routes: [
				closed.route(
					read({
						default: withNotice(),
						irreversible: withNotice(),
					}),
				),
			],
			title: 'Impact',
		}

		expect(verifyContract(contract)).toEqual([
			expect.stringContaining('› irreversible: notice_code'),
		])
	})

	it('leaves any other route as it is', () => {
		const other = read(
			{},
			{
				path: 'plans/{plan_id}',
			},
		)

		expect(closed.route(other)).toBe(other)
	})

	it('publishes the closed model under the open one’s name', () => {
		const { schemas } = contractDocument(
			defineContract({
				routes: [
					defineRoute({
						audience: 'console',
						method: 'GET',
						operationId: 'getThing',
						path: 'thing',
						response: z.object({
							impact: closed.schema,
						}),
						summary: 'Read',
						tag: 'Thing',
					}),
				],
				title: 'Impact',
			}),
			'console',
		).components

		expect(schemas.ActionImpactKind).toMatchObject({
			enum: [
				'invoice',
				'membership',
			],
			example: 'membership',
		})
		expect(schemas.ActionImpactNoticeCode).toMatchObject({
			enum: [
				'plan.archived_by_support',
				'plan.delete_is_final',
				'plan.members_lose_access',
				'plan.nobody_is_reached',
			],
		})
		expect(schemas.ActionImpact).toMatchObject({
			example: {
				action: 'archive',
				notice_code: 'plan.members_lose_access',
			},
		})
	})

	it('types the kinds, so an answer outside the list does not compile', () => {
		expectTypeOf<
			z.output<typeof closed.schema>['impacted'][number]['kind']
		>().toEqualTypeOf<'invoice' | 'membership'>()
	})

	it('shows the first kind and the first code when no example is given', () => {
		const plain = defineActionImpact({
			kinds: [
				'invoice',
			],
			notices: {
				getPlanImpact: {
					cancel: {
						default: 'plan.renewal_stops',
					},
				},
			},
		})

		expect(plain.schema.meta()?.example).toMatchObject({
			action: 'cancel',
			notice_code: 'plan.renewal_stops',
		})
		// Another action, and another operation: neither has a code to give.
		for (const patch of [
			{},
			{
				operationId: 'getTeamImpact',
			},
		]) {
			expect(
				plain.route(
					read(
						{
							default: withNotice(),
						},
						patch,
					),
				).mocks.default,
			).toHaveProperty('notice_code', undefined)
		}
	})

	it('takes at least one kind and one code', () => {
		expect(() =>
			defineActionImpact({
				kinds: [],
				notices: {},
			}),
		).toThrow('at least one kind and one notice code')
	})
})
