import { createExceptions } from '@turystack/exceptions'
import { PaginatedResponseSchema } from '@turystack/query-dsl'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import {
	actionOf,
	listPathOf,
	pathProblem,
	verbKey,
} from '@/contract/contract.actions.js'
import {
	type ContractRoute,
	contractDocument,
	defineContract,
	defineRoute,
	diffContract,
	failure,
} from '@/contract/index.js'

const verdict = z
	.object({
		allowed: z.boolean(),
		reason: z.string().nullable(),
	})
	.superRefine(() => {})

const impactResponse = z.object({
	action: z.string(),
	blocking: z.array(
		z.object({
			code: z.string(),
			count: z.int(),
		}),
	),
	impacted: z.array(
		z.object({
			count: z.int(),
			kind: z.string(),
			sample: z.array(
				z.object({
					id: z.string(),
					label: z.string(),
				}),
			),
		}),
	),
	notice: z.string().nullable(),
	reversible: z.boolean(),
})

const order = z.object({
	order_id: z.string(),
	status: z.string(),
})

const orderWithCan = order.extend({
	can: z.object({
		cancel: verdict,
		delete: verdict,
	}),
})

const ORDER = {
	can: {
		cancel: {
			allowed: true,
			reason: null,
		},
		delete: {
			allowed: false,
			reason: 'order.already_shipped',
		},
	},
	order_id: 'ord_1',
	status: 'paid',
}

const read = (response: z.ZodType = orderWithCan) =>
	defineRoute({
		audience: 'console',
		method: 'GET',
		mocks: {
			blocked: {
				...ORDER,
				can: {
					...ORDER.can,
					cancel: {
						allowed: false,
						reason: 'order.already_shipped',
					},
				},
			},
			default: ORDER,
		},
		operationId: 'getOrdersOrderId',
		path: 'orders/{order_id}',
		response,
		summary: 'Get order',
		tag: 'Order',
	})

const impactInput = (
	actions: [
		string,
		...string[],
	] = [
		'cancel',
		'delete',
	],
) =>
	({
		audience: 'console',
		method: 'GET',
		mocks: {
			blocked: {
				action: 'cancel',
				blocking: [
					{
						code: 'billing.open_invoice',
						count: 1,
					},
				],
				impacted: [],
				notice: null,
				reversible: true,
			},
			default: {
				action: 'cancel',
				blocking: [],
				impacted: [
					{
						count: 3,
						kind: 'shipment',
						sample: [],
					},
				],
				notice: null,
				reversible: true,
			},
			irreversible: {
				action: 'delete',
				blocking: [],
				impacted: [],
				notice: null,
				reversible: false,
			},
			notice: {
				action: 'cancel',
				blocking: [],
				impacted: [],
				notice: 'The seats go back on sale.',
				reversible: true,
			},
		},
		operationId: 'getOrderImpact',
		path: 'orders/{order_id}/impact',
		query: z.object({
			action: z.enum(actions),
		}),
		response: impactResponse,
		summary: 'Get order impact',
		tag: 'Order',
	}) satisfies Parameters<typeof defineRoute>[0]

const impact = (actions?: Parameters<typeof impactInput>[0]) =>
	defineRoute(impactInput(actions))

const orderExceptions = createExceptions((builder) =>
	builder.module('order', {
		conflict: [
			'already_shipped',
		],
	}),
)

const cancel = (decisions: Pick<ContractRoute, 'can' | 'impact'>) =>
	defineRoute({
		audience: 'console',
		exceptions: [
			orderExceptions.alreadyShipped,
		],
		method: 'POST',
		mocks: {
			denied: orderExceptions.alreadyShipped,
		},
		operationId: 'postOrdersOrderIdCancel',
		path: 'orders/{order_id}:cancel',
		summary: 'Cancel order',
		tag: 'Order',
		...decisions,
	})

const remove = (decisions: Pick<ContractRoute, 'can' | 'impact'>) =>
	defineRoute({
		audience: 'console',
		method: 'DELETE',
		mocks: {},
		operationId: 'deleteOrdersOrderId',
		path: 'orders/{order_id}',
		summary: 'Delete order',
		tag: 'Order',
		...decisions,
	})

const contractOf = (routes: ContractRoute[]) =>
	defineContract({
		routes,
		title: 'Orders',
	})

describe('actionOf · what an action route is', () => {
	it('reads a DELETE on an item and a custom method on one, whatever its method', () => {
		expect(
			actionOf({
				method: 'DELETE',
				path: 'orders/{order_id}',
			}),
		).toEqual({
			key: 'delete',
			scope: 'item',
			target: 'orders/{order_id}',
			verb: 'delete',
		})
		expect(
			actionOf({
				method: 'POST',
				path: 'workspaces/{workspace_id}/invites/{invite_id}:mark-sent',
			}),
		).toEqual({
			key: 'mark_sent',
			scope: 'item',
			target: 'workspaces/{workspace_id}/invites/{invite_id}',
			verb: 'mark-sent',
		})

		// A non-POST custom method, or a verb CTL-7 refuses, is still an action:
		// defineRoute refuses its shape, never tells it to drop its decisions.
		for (const [method, path] of [
			[
				'PUT',
				'orders/{order_id}:cancel',
			],
			[
				'PATCH',
				'orders/{order_id}:mark_paid',
			],
			[
				'DELETE',
				'orders/{order_id}:cancel2',
			],
		] as const) {
			expect(
				actionOf({
					method,
					path,
				})?.scope,
			).toBe('item')
		}
	})

	it('reads a custom method or a DELETE on anything else as a collection action', () => {
		for (const [method, path, target, key] of [
			[
				'POST',
				'orders:bulk-cancel',
				'orders',
				'bulk_cancel',
			],
			[
				'POST',
				'session:sign-out',
				'session',
				'sign_out',
			],
			[
				'DELETE',
				'orders',
				'orders',
				'delete',
			],
			[
				'POST',
				'orders/{order_id}/shipping:cancel',
				'orders/{order_id}/shipping',
				'cancel',
			],
		] as const) {
			expect(
				actionOf({
					method,
					path,
				}),
			).toMatchObject({
				key,
				scope: 'collection',
				target,
			})
		}
	})

	it('leaves out the auth steps and plain CRUD', () => {
		for (const [method, path] of [
			[
				'POST',
				'sign-in',
			],
			[
				'PATCH',
				'orders/{order_id}',
			],
			[
				'PUT',
				'orders/{order_id}',
			],
			[
				'GET',
				'orders/{order_id}',
			],
			[
				'POST',
				'orders',
			],
		] as const) {
			expect(
				actionOf({
					method,
					path,
				}),
			).toBeUndefined()
		}
	})

	it('spells the verb as a wire value: snake_case', () => {
		expect(verbKey('mark-paid')).toBe('mark_paid')
		expect(verbKey('markPaid')).toBe('mark_paid')
		expect(verbKey('cancel')).toBe('cancel')
	})
})

describe('CTL-7 · the shape of a contract path', () => {
	it('accepts path parameters in snake_case and a camelCase or kebab-case POST verb', () => {
		for (const path of [
			'orders/{order_id}:cancel',
			'orders/{order_id}:markPaid',
			'orders/{order_id}:mark-paid',
			'orders:bulk-cancel',
			'orders/{order_id}/lines/{line_2_id}',
		]) {
			expect(
				pathProblem({
					method: 'POST',
					path,
				}),
			).toBeUndefined()
		}
	})

	it('refuses a custom method that is not POST, whatever the verb', () => {
		for (const method of [
			'PUT',
			'PATCH',
			'DELETE',
			'GET',
		] as const) {
			expect(() =>
				defineRoute({
					audience: 'console',
					method,
					mocks: {},
					operationId: 'callOrdersOrderIdCancel',
					path: 'orders/{order_id}:cancel',
					summary: 'Cancel order',
					tag: 'Order',
				}),
			).toThrow(`a custom method is POST, never ${method} (CTL-7)`)
		}
	})

	it('refuses a verb outside the one grammar: snake_case, digits, caps runs', () => {
		for (const verb of [
			'mark_paid',
			'cancel2',
			'MarkPaid',
			'exportCSV',
			'mark--paid',
			'mark-Paid',
			'',
		]) {
			expect(() =>
				defineRoute({
					audience: 'console',
					can: 'none',
					impact: 'none',
					method: 'POST',
					mocks: {},
					operationId: 'postOrdersOrderIdVerb',
					path: `orders/{order_id}:${verb}`,
					summary: 'Act on order',
					tag: 'Order',
				}),
			).toThrow(`':${verb}' is not a custom method's verb`)
		}
	})

	it('refuses a param that is not snake_case, an empty segment and a stray ":"', () => {
		for (const [path, message] of [
			[
				'orders/{order-id}:cancel',
				"'{order-id}' is not a path param",
			],
			[
				'orders/{orderId}',
				"'{orderId}' is not a path param",
			],
			[
				'orders/{order_id',
				"'{order_id' is not a path param",
			],
			[
				'orders/{order_id}/',
				'a path has no empty segment',
			],
			[
				'orders//items',
				'a path has no empty segment',
			],
			[
				'orders:x/items',
				'a custom method is the last segment',
			],
			[
				'orders/:cancel',
				'has no target',
			],
		] as const) {
			expect(() =>
				defineRoute({
					audience: 'console',
					method: 'DELETE',
					mocks: {},
					operationId: 'deleteOperation',
					path,
					summary: 'Delete order',
					tag: 'Order',
				}),
			).toThrow(message)
		}
	})
})

describe('CTL-9 · ENT-9 · an action route states its two decisions', () => {
	it('accepts the full pattern: impact read, verdicts on the item read', () => {
		const contract = contractOf([
			read(),
			impact(),
			cancel({
				can: 'guarded',
				impact: 'read',
			}),
			remove({
				can: 'guarded',
				impact: 'read',
			}),
		])

		expect(contract.routes).toHaveLength(4)
	})

	it('accepts an action that reaches nothing and has no rule', () => {
		expect(() =>
			contractOf([
				cancel({
					can: 'none',
					impact: 'none',
				}),
			]),
		).not.toThrow()
	})

	it('refuses an action route with no impact', () => {
		expect(() =>
			cancel({
				can: 'none',
			}),
		).toThrow(
			"[contract] POST orders/{order_id}:cancel: an action route declares `impact` (CTL-9, ARC-CON-11) — 'read' when 'cancel' reaches more than its target or cannot be undone, so the contract holds GET orders/{order_id}/impact?action=cancel; 'none' when it reaches nothing but its target",
		)
		expect(() =>
			remove({
				can: 'none',
			}),
		).toThrow('declares `impact` (CTL-9, ARC-CON-11)')
	})

	it('refuses an action route with no can', () => {
		expect(() =>
			cancel({
				impact: 'none',
			}),
		).toThrow(
			"[contract] POST orders/{order_id}:cancel: an action route on an item declares `can` (ENT-9) — 'guarded' when a business rule may block 'cancel', so GET orders/{order_id} publishes can.cancel; 'none' when nothing but permission does",
		)
	})

	it('refuses a value outside the two decisions', () => {
		expect(() =>
			cancel({
				can: 'none',
				impact: 'maybe' as never,
			}),
		).toThrow('declares `impact`')
	})

	it('refuses the decisions on a route that is no action, pointing to a custom method', () => {
		for (const [method, path] of [
			[
				'PATCH',
				'orders/{order_id}',
			],
			[
				'POST',
				'sign-in',
			],
		] as const) {
			expect(() =>
				defineRoute({
					audience: 'console',
					impact: 'none',
					method,
					mocks: {},
					operationId: 'callOperation',
					path,
					summary: 'Act',
					tag: 'Order',
				}),
			).toThrow(
				'and this route is neither. A business action is a POST custom method (CTL-7)',
			)
		}
	})

	it('holds a collection action to impact, and refuses can on it', () => {
		const sweep = (decisions: Pick<ContractRoute, 'can' | 'impact'>) =>
			defineRoute({
				audience: 'console',
				method: 'POST',
				mocks: {},
				operationId: 'postOrdersBulkCancel',
				path: 'orders:bulk-cancel',
				summary: 'Cancel orders',
				tag: 'Order',
				...decisions,
			})

		expect(() => sweep({})).toThrow(
			"an action route declares `impact` (CTL-9, ARC-CON-11) — 'read' when 'bulk_cancel' reaches more than its target or cannot be undone, so the contract holds GET orders/impact?action=bulk_cancel",
		)
		expect(() =>
			sweep({
				can: 'guarded',
				impact: 'none',
			}),
		).toThrow(
			"`can` is the verdict an item's read carries, and 'bulk_cancel' acts on orders, not on one record",
		)
		expect(() =>
			defineRoute({
				audience: 'console',
				method: 'DELETE',
				mocks: {},
				operationId: 'deleteOrders',
				path: 'orders',
				summary: 'Delete orders',
				tag: 'Order',
			}),
		).toThrow('an action route declares `impact`')
		expect(
			sweep({
				impact: 'none',
			}).impact,
		).toBe('none')
	})

	it("reads a collection action's radius from GET <collection>/impact", () => {
		const sweep = defineRoute({
			audience: 'console',
			impact: 'read',
			method: 'POST',
			mocks: {},
			operationId: 'postOrdersBulkCancel',
			path: 'orders:bulk-cancel',
			summary: 'Cancel orders',
			tag: 'Order',
		})

		expect(() =>
			contractOf([
				sweep,
			]),
		).toThrow(
			"declares impact: 'read', and the contract has no GET orders/impact on /v1/console",
		)
		expect(() =>
			contractOf([
				sweep,
				{
					...impact([
						'bulk_cancel',
					]),
					path: 'orders/impact',
				},
			]),
		).not.toThrow()
	})

	it('refuses two verbs on one target that key the same', () => {
		const mark = (path: string) =>
			defineRoute({
				audience: 'console',
				can: 'none',
				impact: 'none',
				method: 'POST',
				mocks: {},
				operationId: `markOrderPaid${path.length}${path.at(-3)?.toUpperCase()}`,
				path,
				summary: 'Mark order paid',
				tag: 'Order',
			})

		expect(() =>
			contractOf([
				mark('orders/{order_id}:markPaid'),
				mark('orders/{order_id}:mark-paid'),
			]),
		).toThrow(
			"both key 'mark_paid' on orders/{order_id}, so ?action=mark_paid and can.mark_paid could not tell them apart",
		)
		expect(() =>
			contractOf([
				mark('orders/{order_id}:delete'),
				remove({
					can: 'none',
					impact: 'none',
				}),
			]),
		).toThrow("both key 'delete' on orders/{order_id}")
		expect(() =>
			contractOf([
				mark('orders/{order_id}:markPaid'),
				mark('invoices/{invoice_id}:markPaid'),
			]),
		).not.toThrow()
	})

	it('refuses impact: read without the impact read in the contract', () => {
		expect(() =>
			contractOf([
				read(),
				cancel({
					can: 'guarded',
					impact: 'read',
				}),
			]),
		).toThrow(
			"[contract] POST /v1/console/orders/{order_id}:cancel declares impact: 'read', and the contract has no GET orders/{order_id}/impact on /v1/console",
		)
	})

	it('refuses impact: read when the impact read does not accept the verb', () => {
		expect(() =>
			contractOf([
				read(),
				impact([
					'delete',
				]),
				cancel({
					can: 'guarded',
					impact: 'read',
				}),
			]),
		).toThrow(
			"does not accept ?action=cancel — add 'cancel' to its action enum",
		)
	})

	it('refuses an impact read with no required action enum', () => {
		const at = (query?: z.ZodType) =>
			defineRoute({
				...impactInput(),
				query,
			})

		expect(() => at()).toThrow(
			'an impact read takes `query: z.object({ action: z.enum([...]) })`',
		)
		expect(() =>
			at(
				z.object({
					action: z
						.enum([
							'cancel',
						])
						.optional(),
				}),
			),
		).toThrow('`action` of its query is optional')
		expect(() =>
			at(
				z.object({
					action: z.string(),
				}),
			),
		).toThrow('`action` of its query is not an enum')
		expect(() =>
			at(
				z.object({
					action: z.enum([
						'mark-paid',
					]),
				}),
			),
		).toThrow('`action` lists "mark-paid"')
	})

	it('refuses an impact read whose response departs from ActionImpactSchema by type', () => {
		for (const [response, message] of [
			[
				z.object({
					count: z.int(),
				}),
				'its response has count, which ActionImpactSchema does not',
			],
			[
				z.object({
					action: z.string(),
					blocking: z.string(),
					impacted: z.string(),
					notice: z.string(),
					reversible: z.string(),
				}),
				'its response.blocking is not an array',
			],
			[
				impactResponse.extend({
					reversible: z.boolean().optional(),
				}),
				'its response.reversible is not required',
			],
			[
				impactResponse.extend({
					notice: z.string(),
				}),
				'its response.notice is not string|null',
			],
			[
				z.union([
					impactResponse,
					z.object({
						x: z.string(),
					}),
				]),
				'its response is a union',
			],
		] as const) {
			expect(() =>
				defineRoute({
					...impactInput(),
					response,
				}),
			).toThrow(message)
		}
	})

	it('refuses an impact read that is not a GET, not 200 or short of a confirmation', () => {
		expect(() =>
			defineRoute({
				...impactInput(),
				method: 'POST',
			}),
		).toThrow('`impact` is a read — GET <target>/impact?action=<verb>')
		expect(() =>
			defineRoute({
				...impactInput(),
				status: 201,
			}),
		).toThrow('an impact read answers 200, blocked included')

		const { irreversible: _, notice: __, ...short } = impactInput().mocks

		expect(() =>
			defineRoute({
				...impactInput(),
				mocks: short,
			}),
		).toThrow(
			'mocks the four confirmations a person validates — default, notice, blocked, irreversible — or declares one the action never reaches in `unreachable`, with its reason, and has no notice, irreversible',
		)
	})

	it('takes a confirmation the action never reaches, declared with its reason instead of mocked', () => {
		const { irreversible: _, ...reachable } = impactInput().mocks
		const route = defineRoute({
			...impactInput(),
			mocks: reachable,
			unreachable: {
				irreversible: 'a cancelled order is always reopened',
			},
		})

		expect(route.mocks).not.toHaveProperty('irreversible')
		expect(route.unreachable).toEqual({
			irreversible: 'a cancelled order is always reopened',
		})
	})

	it('refuses a confirmation both mocked and unreachable, unreachable with no reason, or the default unreachable', () => {
		expect(() =>
			defineRoute({
				...impactInput(),
				unreachable: {
					irreversible: 'a cancelled order is always reopened',
				},
			}),
		).toThrow("mocks 'irreversible' and declares it unreachable")

		const { irreversible: _, ...reachable } = impactInput().mocks

		expect(() =>
			defineRoute({
				...impactInput(),
				mocks: reachable,
				unreachable: {
					irreversible: ' ',
				},
			}),
		).toThrow("declares 'irreversible' unreachable with no reason")
		expect(() =>
			defineRoute({
				...impactInput(),
				unreachable: {
					default: 'never',
				} as never,
			}),
		).toThrow("declares 'default' unreachable")
	})

	it('refuses unreachable on a route that is no impact read', () => {
		expect(() =>
			defineRoute({
				audience: 'console',
				method: 'GET',
				mocks: {
					default: {},
				},
				operationId: 'getOrders',
				path: 'orders',
				summary: 'List the orders',
				tag: 'Order',
				unreachable: {
					irreversible: 'never',
				},
			}),
		).toThrow(
			'`unreachable` names the confirmations an impact read cannot reach',
		)
	})

	it('refuses can: guarded without the item read', () => {
		expect(() =>
			contractOf([
				cancel({
					can: 'guarded',
					impact: 'none',
				}),
			]),
		).toThrow(
			"declares can: 'guarded', and the contract has no GET orders/{order_id} on /v1/console to publish can.cancel",
		)
	})

	it('refuses can: guarded when the item read has no can.<verb>', () => {
		for (const response of [
			order,
			order.extend({
				can: z.object({
					delete: verdict,
				}),
			}),
		]) {
			expect(() =>
				contractOf([
					read(response),
					cancel({
						can: 'guarded',
						impact: 'none',
					}),
				]),
			).toThrow('the response of GET orders/{order_id} has no')
		}
	})

	it('refuses a can.<verb> named right and typed, nested or optional wrong', () => {
		for (const [response, message] of [
			[
				order.extend({
					can: z.object({
						cancel: z.boolean(),
					}),
				}),
				'has a can.cancel that is not a verdict',
			],
			[
				order.extend({
					can: z.object({
						cancel: z.object({
							allowed: z.string(),
							reason: z.number(),
						}),
					}),
				}),
				'has a can.cancel that is not a verdict',
			],
			[
				order.extend({
					can: z.object({
						cancel: z.object({
							allowed: z.boolean(),
							reason: z.string().nullable().optional(),
						}),
					}),
				}),
				'has a can.cancel that is not a verdict',
			],
			[
				order.extend({
					can: z.object({
						cancel: verdict.optional(),
					}),
				}),
				'has can.cancel optional',
			],
			[
				order.extend({
					can: z
						.object({
							cancel: verdict,
						})
						.optional(),
				}),
				'has can optional',
			],
			[
				order.extend({
					meta: z.object({
						can: z.object({
							cancel: verdict,
						}),
					}),
				}),
				'has no top-level can',
			],
			[
				z.union([
					orderWithCan,
					order,
				]),
				'has no top-level can on a branch of its union',
			],
		] as const) {
			expect(() =>
				contractOf([
					read(response),
					cancel({
						can: 'guarded',
						impact: 'none',
					}),
				]),
			).toThrow(message)
		}
	})

	it('finds can through an intersection, a refined object and every branch of a union', () => {
		for (const response of [
			z.intersection(
				order,
				z.object({
					can: z.object({
						cancel: verdict,
					}),
				}),
			),
			orderWithCan.superRefine(() => {}),
			z.union([
				orderWithCan,
				orderWithCan.extend({
					note: z.string(),
				}),
			]),
		]) {
			expect(() =>
				contractOf([
					read(response),
					cancel({
						can: 'guarded',
						impact: 'none',
					}),
				]),
			).not.toThrow()
		}
	})

	describe('the list of the collection carries the verdict on each item', () => {
		const list = (response: z.ZodType, audience = 'console') =>
			defineRoute({
				audience,
				method: 'GET',
				mocks: {
					default: {
						data: [
							ORDER,
						],
						meta: {
							has_more: false,
							limit: 10,
							mode: 'cursor',
						},
					},
				},
				operationId: 'getOrders',
				path: 'orders',
				response,
				summary: 'List orders',
				tag: 'Order',
			})

		it('accepts a list whose every item publishes can.<verb>', () => {
			for (const response of [
				PaginatedResponseSchema(orderWithCan),
				PaginatedResponseSchema(
					z.union([
						orderWithCan,
						orderWithCan.extend({
							note: z.string(),
						}),
					]),
				),
			]) {
				expect(() =>
					contractOf([
						read(),
						list(response),
						cancel({
							can: 'guarded',
							impact: 'none',
						}),
					]),
				).not.toThrow()
			}
		})

		it('refuses a list whose items carry no can.<verb>, or carry it wrong', () => {
			for (const [response, message] of [
				[
					PaginatedResponseSchema(order),
					'the response of GET orders on each item of data has no top-level can',
				],
				[
					PaginatedResponseSchema(
						order.extend({
							can: z.object({
								delete: verdict,
							}),
						}),
					),
					'on each item of data has no can.cancel',
				],
				[
					PaginatedResponseSchema(
						order.extend({
							can: z.object({
								cancel: verdict.optional(),
							}),
						}),
					),
					'on each item of data has can.cancel optional',
				],
				[
					PaginatedResponseSchema(
						order.extend({
							can: z.object({
								cancel: z.boolean(),
							}),
						}),
					),
					'on each item of data has a can.cancel that is not a verdict',
				],
				[
					PaginatedResponseSchema(
						z.union([
							orderWithCan,
							order,
						]),
					),
					'on each item of data has no top-level can on a branch of its union',
				],
				[
					orderWithCan,
					'has no required data array',
				],
				[
					z.object({
						data: z.array(orderWithCan).optional(),
					}),
					'has no required data array',
				],
			] as const) {
				expect(() =>
					contractOf([
						read(),
						list(response),
						cancel({
							can: 'guarded',
							impact: 'none',
						}),
					]),
				).toThrow(message)
			}
		})

		it('names the page envelope and the one read per page in the refusal', () => {
			expect(() =>
				contractOf([
					read(),
					list(PaginatedResponseSchema(order)),
					cancel({
						can: 'guarded',
						impact: 'none',
					}),
				]),
			).toThrow(
				"PaginatedResponseSchema(<item with can: CanSchema(['cancel'])>)",
			)
		})

		it('checks a DELETE guarded on the item the same way', () => {
			expect(() =>
				contractOf([
					read(),
					list(PaginatedResponseSchema(order)),
					remove({
						can: 'guarded',
						impact: 'none',
					}),
				]),
			).toThrow('the response of GET orders on each item of data')
		})

		it('reads the list in the same audience only, and none when there is no list', () => {
			expect(() =>
				contractOf([
					read(),
					list(PaginatedResponseSchema(order), 'backoffice'),
					cancel({
						can: 'guarded',
						impact: 'none',
					}),
				]),
			).not.toThrow()
		})

		it('leaves the list alone when the action declares can: none', () => {
			expect(() =>
				contractOf([
					read(order),
					list(PaginatedResponseSchema(order)),
					cancel({
						can: 'none',
						impact: 'none',
					}),
				]),
			).not.toThrow()
		})

		it('finds the list of a nested item by dropping its last param', () => {
			expect(listPathOf('orders/{order_id}')).toBe('orders')
			expect(listPathOf('workspaces/{workspace_id}/invites/{invite_id}')).toBe(
				'workspaces/{workspace_id}/invites',
			)
			expect(listPathOf('orders')).toBeUndefined()
			expect(listPathOf('{order_id}')).toBeUndefined()
		})
	})

	it('reads the siblings in the same audience only', () => {
		expect(() =>
			contractOf([
				{
					...read(),
					audience: 'backoffice',
				},
				cancel({
					can: 'guarded',
					impact: 'none',
				}),
			]),
		).toThrow('has no GET orders/{order_id} on /v1/console')
	})
})

describe('the decisions in the document', () => {
	const contract = contractOf([
		read(),
		impact(),
		cancel({
			can: 'guarded',
			impact: 'read',
		}),
		remove({
			can: 'none',
			impact: 'none',
		}),
	])
	const document = contractDocument(contract, 'console')

	it('publishes x-impact and x-can on each action', () => {
		const paths = document.paths as Record<
			string,
			Record<string, Record<string, unknown>>
		>

		expect(
			paths['/api/v1/console/orders/{order_id}:cancel']?.post,
		).toMatchObject({
			'x-can': 'guarded',
			'x-impact': 'read',
		})
		expect(paths['/api/v1/console/orders/{order_id}']?.delete).toMatchObject({
			'x-can': 'none',
			'x-impact': 'none',
		})
		expect(paths['/api/v1/console/orders/{order_id}']?.get).not.toHaveProperty(
			'x-impact',
		)
	})

	it('leaves them out of the comparison with the real API', () => {
		const real = JSON.parse(JSON.stringify(document)) as Record<string, unknown>
		const paths = real.paths as Record<
			string,
			Record<string, Record<string, unknown>>
		>

		for (const item of Object.values(paths)) {
			for (const operation of Object.values(item)) {
				delete operation['x-can']
				delete operation['x-impact']
			}
		}

		expect(
			diffContract(contract, {
				console: real,
			}),
		).toEqual([])
	})
})
