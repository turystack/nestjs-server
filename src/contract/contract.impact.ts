import { type ActionImpact, ActionImpactSchema } from '@turystack/fields'
import { z } from 'zod'

import { isImpactRoute } from '@/contract/contract.actions.js'
import { isFailure } from '@/contract/contract.define.js'
import type { ContractRoute, MockContext } from '@/contract/contract.types.js'

/**
 * The code of each notice an action's impact may carry, by scenario of its
 * read. A key that is no scenario names a notice only the backend writes.
 */
export type ActionImpactNotices = Readonly<
	Record<string, Readonly<Record<string, string>>>
>

export type ActionImpactOptions<TKind extends string> = {
	/** Everything an action may reach. A new kind enters here before it is answered. */
	kinds: readonly TKind[]
	/**
	 * The notices of each impact read: `operationId` → `?action=` → scenario →
	 * code. `<audience>.<operationId>` answers first, for an operation whose
	 * notices differ in one audience.
	 */
	notices: Readonly<Record<string, ActionImpactNotices>>
	/** What the document shows; the first kind and the first code when left out. */
	example?: {
		action?: string
		kind?: NoInfer<TKind>
		notice?: string
		notice_code?: string
	}
}

/** The impact read of one action, with its kinds and its notices closed. */
export type ClosedActionImpact<TKind extends string> = Omit<
	ActionImpact,
	'impacted'
> & {
	impacted: (Omit<ActionImpact['impacted'][number], 'kind'> & {
		kind: TKind
	})[]
	notice_code: string | null
}

const unique = (values: readonly string[]) => [
	...new Set(values),
]

/**
 * `ActionImpactSchema` with its two open strings closed: the `kind` of what an
 * action reaches becomes one of `kinds`, and the `notice` gains a
 * `notice_code`, null together with it, so a client translates a notice instead
 * of reading its text.
 *
 * - `schema` — the response, published as the same `ActionImpact` model, with
 *   `ActionImpactKind` and `ActionImpactNoticeCode`.
 * - `answer` — the same for a controller's `@Route`: an impact with no notice is
 *   answered with `notice_code: null`, and a notice with no code is refused.
 * - `route` — an impact read (`GET <target>/impact`) with that response and the
 *   code in each of its mocks; any other route comes back as it is. A notice
 *   with no code declared is left without one, and `verifyContract` names it.
 *
 * @example
 * ```ts
 * export const actionImpact = defineActionImpact({
 *   kinds: ['invoice', 'membership'],
 *   notices: {
 *     getOrderImpact: { cancel: { notice: 'order.cancel_without_refund' } },
 *   },
 * })
 *
 * defineContract({ routes: routes.map(actionImpact.route), title })
 * ```
 */
export function defineActionImpact<const TKind extends string>({
	example = {},
	kinds,
	notices,
}: ActionImpactOptions<TKind>) {
	const codes = unique(
		Object.values(notices).flatMap((actions) =>
			Object.values(actions).flatMap((scenarios) => Object.values(scenarios)),
		),
	).sort()
	const [firstKind] = kinds
	const [firstCode] = codes

	if (firstKind === undefined || firstCode === undefined) {
		throw new Error(
			'[contract] defineActionImpact closes two lists, so it takes at least one kind and one notice code — ActionImpactSchema() of @turystack/fields is the open one',
		)
	}

	const open = ActionImpactSchema()
	const kindExample = example.kind ?? firstKind
	const codeExample = example.notice_code ?? firstCode
	const kind = z
		.enum(
			kinds as readonly string[] as [
				string,
				...string[],
			],
		)
		.meta({
			description: 'Kind of the records reached',
			example: kindExample,
			id: 'ActionImpactKind',
		})
	const noticeCode = z
		.enum(
			codes as [
				string,
				...string[],
			],
		)
		.meta({
			description: 'Stable code of a notice, the same in every language',
			example: codeExample,
			id: 'ActionImpactNoticeCode',
		})
	const impacted = open.shape.impacted.element
		.safeExtend({
			kind,
		})
		.meta({
			description: 'Records of one kind the action reaches besides its target.',
			example: {
				count: 2,
				kind: kindExample,
				sample: [],
			},
			id: 'ActionImpacted',
		})
	const schema = open
		.safeExtend({
			impacted: z.array(impacted),
			notice_code: noticeCode.nullable().meta({
				description: 'Code of the notice; null together with it',
				example: null,
			}),
		})
		.meta({
			description: 'What an action reaches, read before it is confirmed.',
			example: {
				action: example.action ?? 'cancel',
				blocking: [],
				impacted: [],
				notice: example.notice ?? 'The amount paid is not returned.',
				notice_code: codeExample,
				reversible: false,
			},
			id: 'ActionImpact',
		}) as unknown as z.ZodType<
		ClosedActionImpact<TKind>,
		ClosedActionImpact<TKind>
	>
	const answer = z.preprocess(
		(impact) =>
			(impact as Partial<ActionImpact> | null)?.notice === null
				? {
						...(impact as ActionImpact),
						notice_code: null,
					}
				: impact,
		schema,
	)

	const withCode = (
		route: ContractRoute,
		scenario: string,
		mock: unknown,
	): unknown => {
		const isRefusal = isFailure(mock)

		if (isRefusal) {
			return mock
		}

		const impact = mock as ActionImpact

		if (impact.notice === null) {
			return {
				...impact,
				notice_code: null,
			}
		}

		const declared =
			(notices[`${route.audience}.${route.operationId}`] ??
				notices[route.operationId])?.[impact.action] ?? {}
		// One code for the action is every scenario's; of several, only the
		// scenario's own.
		const distinct = unique(Object.values(declared))
		const only = distinct.length === 1 ? distinct[0] : undefined

		return {
			...impact,
			notice_code: declared[scenario] ?? only,
		}
	}

	const route = (declared: ContractRoute): ContractRoute => {
		const isRead = isImpactRoute(declared)

		if (!isRead) {
			return declared
		}

		return {
			...declared,
			mocks: Object.fromEntries(
				Object.entries(declared.mocks).map(([scenario, mock]) => [
					scenario,
					typeof mock === 'function'
						? (context: MockContext<never>) =>
								withCode(declared, scenario, mock(context))
						: withCode(declared, scenario, mock),
				]),
			) as ContractRoute['mocks'],
			response: schema,
		}
	}

	return {
		answer,
		codes,
		kinds,
		route,
		schema,
	}
}
