import { createExceptions } from '@turystack/exceptions'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import {
	defineContract,
	defineRoute,
	failure,
	scenarioTags,
	uncoveredScenarios,
} from '@/contract/index.js'

const invitationExceptions = createExceptions((builder) =>
	builder.module('invitation', {
		notFound: [
			'not_found',
		],
	}),
)

const invitation = z.object({
	email: z.string(),
	invitation_id: z.string(),
})

/** A helper builds the mocks, so only running the contract can list them. */
function listMocks(audience: string) {
	return {
		default: () => ({
			data: [],
			owner: audience,
		}),
		denied: failure(403, 'access.forbidden', 'Not allowed'),
		empty: {
			data: [],
		},
		unavailable: failure(503, 'SERVICE_UNAVAILABLE', 'Try again later'),
	}
}

const contract = defineContract({
	routes: [
		defineRoute({
			audience: 'console',
			method: 'GET',
			mocks: listMocks('console'),
			operationId: 'listInvitations',
			path: 'invitations',
			response: z.object({
				data: z.array(invitation),
			}),
			summary: 'List invitations',
			tag: 'Invitation',
		}),
		defineRoute({
			audience: 'console',
			can: 'none',
			exceptions: [
				invitationExceptions.notFound,
			],
			impact: 'none',
			method: 'POST',
			mocks: {
				error: invitationExceptions.notFound,
			},
			operationId: 'revokeInvitation',
			path: 'invitations/{invitation_id}:revoke',
			pathParameters: z.object({
				invitation_id: z.string(),
			}),
			summary: 'Revoke',
			tag: 'Invitation',
		}),
	],
	title: 'Acme',
})

const EVERY = [
	'@console.listInvitations:default',
	'@console.listInvitations:denied',
	'@console.listInvitations:empty',
	'@console.revokeInvitation:default',
	'@console.revokeInvitation:error',
]

/** One e2e file whose tests carry every tag, one test each. */
const covered = EVERY.map(
	(tag) => `it('reproduces it ${tag}', async () => {})`,
).join('\n')

describe('scenarioTags', () => {
	it('lists every route and every scenario, under its published operationId', () => {
		expect(scenarioTags(contract)).toEqual(EVERY)
	})

	/**
	 * The real API cannot be made to fail on purpose, so a 5xx mock asks for a
	 * test nobody can write.
	 */
	it('names the tag after the audience and the operationId the route declares', () => {
		expect(
			scenarioTags(
				defineContract({
					routes: [
						defineRoute({
							audience: 'console',
							method: 'GET',
							operationId: 'getMember',
							path: 'members/{membership_id}',
							response: z.object({}),
							summary: 'Member',
							tag: 'Member',
						}),
					],
					title: 'Acme',
				}),
			),
		).toEqual([
			'@console.getMember:default',
		])
	})

	it('keeps two versions of one route apart, naming a version other than 1', () => {
		const route = (version: number) =>
			defineRoute({
				audience: 'console',
				method: 'GET',
				mocks: {
					empty: {},
				},
				operationId: 'getProfile',
				path: 'profile',
				response: z.object({}),
				summary: 'Profile',
				tag: 'Profile',
				version,
			})

		expect(
			scenarioTags(
				defineContract({
					routes: [
						route(1),
						route(2),
					],
					title: 'Acme',
				}),
			),
		).toEqual([
			'@console.getProfile:default',
			'@console.getProfile:empty',
			'@console.getProfileV2:default',
			'@console.getProfileV2:empty',
		])
	})

	it('refuses two routes of one audience that declare one operationId, and takes it on two audiences', () => {
		const route = (path: string) =>
			defineRoute({
				audience: 'console',
				method: 'GET',
				mocks: {
					empty: {},
				},
				operationId: 'getOperation',
				path,
				response: z.object({}),
				summary: 'X',
				tag: 'X',
			})

		expect(() =>
			defineContract({
				routes: [
					route('a-b'),
					route('a_b'),
				],
				title: 'Acme',
			}),
		).toThrow(
			'GET /v1/console/a-b and GET /v1/console/a_b both declare the operationId getOperation on console',
		)
		expect(() =>
			defineContract({
				routes: [
					route('a-b'),
					{
						...route('a-b'),
						audience: 'backoffice',
					},
				],
				title: 'Acme',
			}),
		).not.toThrow()
	})

	it('leaves out a failure with a 5xx status, and keeps a 4xx one', () => {
		expect(scenarioTags(contract)).not.toContain(
			'@console.listInvitations:unavailable',
		)
		expect(scenarioTags(contract)).toContain('@console.revokeInvitation:error')
	})
})

describe('uncoveredScenarios', () => {
	it('is empty when every scenario is in the title of a test that runs', () => {
		expect(
			uncoveredScenarios(contract, [
				covered,
			]),
		).toEqual([])
	})

	it('reads the tags across files, in any quotes', () => {
		expect(
			uncoveredScenarios(contract, [
				`it("a ${EVERY[0]} and ${EVERY[1]}", () => {})`,
				`test(\`b ${EVERY[2]}\`, () => {})`,
				`it.concurrent('c ${EVERY[3]}', () => {})\nit('d ${EVERY[4]}', () => {})`,
			]),
		).toEqual([])
	})

	it('counts a critical case kept out of production, and that condition alone', () => {
		const [tag] = EVERY
		const written = (call: string) =>
			`${call}('${tag}', async () => {\n  await outsideProduction()\n})`

		for (const call of [
			'smoke.runIf(outsideProduction())',
			'smoke . runIf ( outsideProduction ( ) )',
			'smoke\n\t.runIf(outsideProduction())',
		]) {
			expect(
				uncoveredScenarios(contract, [
					written(call),
				]),
			).toEqual(EVERY.slice(1))
		}

		for (const call of [
			'it.runIf(outsideProduction())',
			'smoke.skipIf(outsideProduction())',
			'smoke.runIf(!outsideProduction())',
			'smoke.runIf(outsideProduction() && hasDatabase())',
			'smoke.runIf(outsideProduction)',
			'smoke.runIf(true)',
			'smoke.each([1]).runIf(outsideProduction())',
			'smoke.runIf(outsideProduction()).each([1])',
		]) {
			expect(
				uncoveredScenarios(contract, [
					written(call),
				]),
			).toContain(tag)
		}

		expect(
			uncoveredScenarios(contract, [
				`describe.skip('s', () => {\n  ${written('smoke.runIf(outsideProduction())')}\n})`,
			]),
		).toContain(tag)
	})

	it('reads the title of a smoke case as a test that runs, and a skipped one as one that does not', () => {
		expect(
			uncoveredScenarios(contract, [
				EVERY.map(
					(tag) => `smoke('a critical case ${tag}', async () => {})`,
				).join('\n'),
			]),
		).toEqual([])
		expect(
			uncoveredScenarios(contract, [
				`smoke.todo('${EVERY[0]}')`,
				`smoke.skip('${EVERY[1]}', async () => {})`,
			]),
		).toEqual(EVERY)
	})

	// The negative control: the same file, one tag short.
	it('names the scenario whose tag no test carries', () => {
		expect(
			uncoveredScenarios(contract, [
				covered.replace(' @console.listInvitations:empty', ''),
			]),
		).toEqual([
			'@console.listInvitations:empty',
		])
		expect(uncoveredScenarios(contract, [])).toEqual(EVERY)
	})

	it('counts a tag only in a title, never in a body, a comment or a describe', () => {
		const elsewhere = [
			`it('lists', () => { expect('${EVERY[0]}').toBeTruthy() })`,
			`// it('lists ${EVERY[1]}', () => {})`,
			`/* it('lists ${EVERY[2]}', () => {}) */`,
			`describe('${EVERY[3]}', () => {})`,
			`const title = '${EVERY[4]}'`,
		]

		expect(uncoveredScenarios(contract, elsewhere)).toEqual(EVERY)
	})

	it('does not count a test that never runs', () => {
		const skipped = [
			`it.skip('a ${EVERY[0]}', () => {})`,
			`it.todo('b ${EVERY[1]}')`,
			`xit('c ${EVERY[2]}', () => {})`,
			`it.fails('d ${EVERY[3]}', () => {})`,
			`describe.skip('suite', () => {\n  it('e ${EVERY[4]}', () => {})\n})`,
		]

		expect(uncoveredScenarios(contract, skipped)).toEqual(EVERY)
	})

	it('runs a test after a skipped describe closes', () => {
		expect(
			uncoveredScenarios(contract, [
				`describe.skip('suite', () => {\n  it('x', () => {})\n})\n${covered}`,
			]),
		).toEqual([])
	})

	/** `:empty` is not `:empty-page`: a longer scenario never covers a shorter one. */
	it('matches a whole tag, not its prefix', () => {
		expect(
			uncoveredScenarios(contract, [
				covered.replace(
					'@console.listInvitations:empty',
					'@console.listInvitations:empty-page',
				),
			]),
		).toEqual([
			'@console.listInvitations:empty',
		])
	})

	describe('a scenario only a third party can produce', () => {
		const only = (tag: string) => covered.replace(` ${tag}`, '')

		it('is exempted by name, with the reason', () => {
			expect(
				uncoveredScenarios(
					contract,
					[
						only('@console.listInvitations:default'),
					],
					{
						'@console.listInvitations:default': 'the provider signs it',
					},
				),
			).toEqual([])
		})

		it('is reported when the contract declares no such scenario', () => {
			expect(
				uncoveredScenarios(
					contract,
					[
						covered,
					],
					{
						'@console.listInvitations:unavailable': 'a 5xx is never asked for',
					},
				),
			).toEqual([
				'@console.listInvitations:unavailable is exempted and the contract declares no such scenario',
			])
		})

		it('is reported when a test reproduces it after all', () => {
			expect(
				uncoveredScenarios(
					contract,
					[
						covered,
					],
					{
						'@console.listInvitations:default': 'the provider signs it',
					},
				),
			).toEqual([
				'@console.listInvitations:default is exempted and a test reproduces it: drop the exemption',
			])
		})

		it('refuses an exemption with no reason', () => {
			expect(() =>
				uncoveredScenarios(
					contract,
					[
						covered,
					],
					{
						'@console.listInvitations:default': ' ',
					},
				),
			).toThrow(/with no reason/u)
		})
	})

	/**
	 * The body of `describe.skipIf(c)('…', body)` is the second call: reading
	 * the first as the suite let every test inside it count.
	 */
	it('does not count a test under skipIf, runIf or a skipped each, whatever the condition', () => {
		const tag = EVERY[0]
		const conditional = [
			`describe.skipIf(true)('s', () => {\n  it('${tag}', () => {})\n})`,
			`describe.skipIf(false)('s', () => {\n  it('${tag}', () => {})\n})`,
			`describe.runIf(false)('s', () => {\n  it('${tag}', () => {})\n})`,
			`describe.runIf(true)('s', () => {\n  it('${tag}', () => {})\n})`,
			`describe.skip.each([1])('s', () => {\n  it('${tag}', () => {})\n})`,
			`suite.skipIf(process.env.CI)('s', () => {\n  test('${tag}', () => {})\n})`,
			`it.skipIf(true)('${tag}', () => {})`,
			`it.runIf(true)('${tag}', () => {})`,
			`test.skip.each([1])('${tag}', () => {})`,
		]

		for (const source of conditional) {
			expect(
				uncoveredScenarios(contract, [
					source,
				]),
			).toContain(tag)
		}
	})

	it('counts a test inside a describe.each, and one after a skipIf suite closes', () => {
		expect(
			uncoveredScenarios(contract, [
				`describe.each([1])('s %s', () => {\n  it('${EVERY[0]}', () => {})\n})`,
				`describe.skipIf(true)('s', () => {\n  it('x', () => {})\n})\nit('${EVERY[1]}', () => {})`,
			]),
		).toEqual(EVERY.slice(2))
	})

	it('counts nothing from a file with an .only, and still counts the other files', () => {
		for (const only of [
			`it.only('other', () => {})`,
			`describe.only('o', () => {})`,
			`test.concurrent.only('other', () => {})`,
			`fit('other', () => {})`,
		]) {
			expect(
				uncoveredScenarios(contract, [
					`${only}\n${covered}`,
				]),
			).toEqual(EVERY)
		}

		expect(
			uncoveredScenarios(contract, [
				`it.only('other', () => {})`,
				covered,
			]),
		).toEqual([])
	})

	it('reads it( only in code, never inside a string, a template or a regex', () => {
		const tag = EVERY[0]
		const notTests = [
			`const s = "it('${tag}', () => {})"`,
			`const r = /it('${tag}')/`,
			`const t = \`it('${tag}', () => {})\``,
			`it(\`\${false ? '${tag}' : 'nothing'}\`, () => {})`,
		]

		for (const source of notTests) {
			expect(
				uncoveredScenarios(contract, [
					source,
				]),
			).toContain(tag)
		}

		// A template's literal text is still its title.
		expect(
			uncoveredScenarios(contract, [
				`const n = 1 / 2\nit(\`\${n} ${tag}\`, () => {})`,
			]),
		).not.toContain(tag)
	})

	it('reads the titles past every literal an e2e file holds, closed or left open', () => {
		const tag = EVERY[0]
		const counted = [
			`/* it('nothing')\n   spans lines */\nit('${tag}', () => {})`,
			`it('it\\'s ${tag}', () => {})`,
			`const r = /[/]\\/x/gi\nit('${tag}', () => {})`,
			`function f() {\n  return /a/\n}\nit('${tag}', () => {})`,
			`it(\`\${{ a: 'x' }['a']} \${\`in\`} \${/* c */ 1} \${// line\n2} \\\` ${tag}\`, () => {})`,
			`it('${tag}', () => {})\nconst t = \`never closed \${'x'`,
			`const r = /never closed\nit('${tag}', () => {})`,
			`const s = 'never closed\nit('${tag}', () => {})`,
			`it('${tag}', () => {})\n/* never closed it('x')`,
		]

		for (const source of counted) {
			expect(
				uncoveredScenarios(contract, [
					source,
				]),
			).not.toContain(tag)
		}

		const notCounted = [
			`describe.skip('never closed', () => {\n  it('${tag}', () => {})`,
			`xit('${tag}', () => {})`,
			`it.each([1])('${tag}', () => {})`,
			`const name = '${tag}'\nit(name, () => {})`,
			`it(/${tag}/, () => {})`,
		]

		for (const source of notCounted) {
			expect(
				uncoveredScenarios(contract, [
					source,
				]),
			).toContain(tag)
		}
	})

	it('reads a tag as a whole word: a left boundary, and a dot belongs to the key', () => {
		expect(
			uncoveredScenarios(contract, [
				covered.replace(
					' @console.listInvitations:empty',
					' x@console.listInvitations:empty',
				),
			]),
		).toEqual([
			'@console.listInvitations:empty',
		])
		expect(
			uncoveredScenarios(contract, [
				covered.replace(
					'@console.listInvitations:empty',
					'@console.listInvitations:empty.extra',
				),
			]),
		).toEqual([
			'@console.listInvitations:empty',
		])
		expect(
			uncoveredScenarios(contract, [
				`it('(@console.listInvitations:empty)', () => {})`,
			]),
		).not.toContain('@console.listInvitations:empty')
	})

	it('does not cover a key with a longer one that only adds a dot', () => {
		const dotted = defineContract({
			routes: [
				defineRoute({
					audience: 'console',
					method: 'GET',
					mocks: {
						a: {},
						'a.b': {},
					},
					operationId: 'getProfile',
					path: 'profile',
					response: z.object({}),
					summary: 'Profile',
					tag: 'Profile',
				}),
			],
			title: 'Acme',
		})

		expect(
			uncoveredScenarios(dotted, [
				`it('@console.getProfile:a.b @console.getProfile:default', () => {})`,
			]),
		).toEqual([
			'@console.getProfile:a',
		])
	})

	it('refuses a contract with no routes: comparing nothing proves nothing', () => {
		expect(() =>
			uncoveredScenarios(
				defineContract({
					routes: [],
					title: 'Empty',
				}),
				[],
			),
		).toThrow(/declares no routes/u)
	})
})
