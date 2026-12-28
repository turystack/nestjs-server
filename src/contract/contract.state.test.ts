import { describe, expect, it } from 'vitest'

import { createDesignState } from '@/contract/contract.state.js'
import type { ContractRoute } from '@/contract/contract.types.js'

function route(
	method: ContractRoute['method'],
	path: string,
	extra: Partial<ContractRoute> = {},
): ContractRoute {
	return {
		audience: 'console',
		method,
		mocks: {},
		operationId: 'anyOperation',
		path,
		status: 200,
		summary: path,
		tag: 'Member',
		version: 1,
		...extra,
	}
}

const list = route('GET', 'members')
const item = route('GET', 'members/{membership_id}')
const update = route('PATCH', 'members/{membership_id}')
const changeRole = route('POST', 'members/{membership_id}:change-role')
const remove = route('DELETE', 'members/{membership_id}')
const create = route('POST', 'members')
const profile = route('GET', 'profile')
const updateProfile = route('PATCH', 'profile')
const signOutOthers = route('POST', 'sessions:revoke-others', {
	removes: {
		current: false,
	},
})
const sessions = route('GET', 'sessions')

const page = {
	data: [
		{
			membership_id: 'm1',
			name: 'Ana',
			role: 'admin',
		},
		{
			membership_id: 'm2',
			name: 'Bia',
			role: 'member',
		},
	],
	meta: {
		mode: 'page',
	},
}

const routes = [
	list,
	item,
	update,
	changeRole,
	remove,
	create,
	profile,
	updateProfile,
	signOutOthers,
	sessions,
]

describe('createDesignState', () => {
	it('lists a list as its scenario builds it while nothing changed', () => {
		const state = createDesignState(routes)

		expect(
			state.answer(list, {
				body: undefined,
				concretePath: 'members',
				pathParameters: {},
				value: page,
			}),
		).toBe(page)
	})

	it('shows an update and an action on the list and on the item', () => {
		const state = createDesignState(routes)

		state.answer(update, {
			body: {
				name: 'Ana Souza',
			},
			concretePath: 'members/m1',
			pathParameters: {
				membership_id: 'm1',
			},
			value: undefined,
		})
		state.answer(changeRole, {
			body: {
				role_id: 'r9',
			},
			concretePath: 'members/m2:change-role',
			pathParameters: {
				membership_id: 'm2',
			},
			value: {
				membership_id: 'm2',
				role: 'admin',
			},
		})

		expect(
			state.answer(list, {
				body: undefined,
				concretePath: 'members',
				pathParameters: {},
				value: page,
			}),
		).toEqual({
			...page,
			data: [
				{
					membership_id: 'm1',
					name: 'Ana Souza',
					role: 'admin',
				},
				{
					membership_id: 'm2',
					name: 'Bia',
					role: 'admin',
				},
			],
		})
		expect(
			state.answer(item, {
				body: undefined,
				concretePath: 'members/m1',
				pathParameters: {
					membership_id: 'm1',
				},
				value: {
					can: {},
					membership_id: 'm1',
					name: 'Ana',
				},
			}),
		).toEqual({
			can: {},
			membership_id: 'm1',
			name: 'Ana Souza',
		})
	})

	it('answers a created item by its new id, and a delete takes it out again', () => {
		const state = createDesignState(routes)
		const created = state.answer(create, {
			body: {
				name: 'Caio',
			},
			concretePath: 'members',
			pathParameters: {},
			value: {
				membership_id: 'm1',
				name: 'Ana',
				role: 'member',
			},
		}) as {
			membership_id: string
		}

		expect(created).toMatchObject({
			name: 'Caio',
			role: 'member',
		})
		expect(created.membership_id).not.toBe('m1')
		expect(
			state.answer(item, {
				body: undefined,
				concretePath: `members/${created.membership_id}`,
				pathParameters: {
					membership_id: created.membership_id,
				},
				value: {
					membership_id: 'm1',
					name: 'Ana',
					role: 'admin',
				},
			}),
		).toEqual({
			membership_id: created.membership_id,
			name: 'Caio',
			role: 'member',
		})

		state.answer(remove, {
			body: undefined,
			concretePath: `members/${created.membership_id}`,
			pathParameters: {
				membership_id: created.membership_id,
			},
			value: undefined,
		})

		expect(
			state.answer(list, {
				body: undefined,
				concretePath: 'members',
				pathParameters: {},
				value: page,
			}),
		).toEqual(page)
	})

	it('keeps a date of the answer a date, on a create and on an item read after it', () => {
		const state = createDesignState(routes)
		const at = new Date('2026-12-08T18:00:00.000Z')
		const created = state.answer(create, {
			body: {
				name: 'Caio',
			},
			concretePath: 'members',
			pathParameters: {},
			value: {
				created_at: at,
				membership_id: 'm1',
				name: 'Ana',
			},
		}) as {
			created_at: unknown
			membership_id: string
		}

		expect(created.created_at).toBeInstanceOf(Date)
		expect(created.created_at).toEqual(at)
		expect(
			state.answer(item, {
				body: undefined,
				concretePath: `members/${created.membership_id}`,
				pathParameters: {
					membership_id: created.membership_id,
				},
				value: {
					created_at: new Date('2026-01-01T00:00:00.000Z'),
					membership_id: 'm1',
					name: 'Ana',
				},
			}),
		).toMatchObject({
			created_at: at,
		})
	})

	it('gives a created item a new id of the table its mock answered, and a UUID to a foreign one', () => {
		const state = createDesignState(routes)
		const answered = 'mbr_00VdDB0dsU6VR8YL7XH7stf4'
		const created = state.answer(create, {
			body: {
				name: 'Caio',
			},
			concretePath: 'members',
			pathParameters: {},
			value: {
				membership_id: answered,
				name: 'Ana',
			},
		}) as {
			membership_id: string
		}
		const foreign = state.answer(create, {
			body: {
				name: 'Duda',
			},
			concretePath: 'members',
			pathParameters: {},
			value: {
				membership_id: '01930f4a-3d10-7f42-a81b-6c2e9d5f4a00',
				name: 'Ana',
			},
		}) as {
			membership_id: string
		}

		expect(created.membership_id).toMatch(/^mbr_[0-9A-Za-z]{24}$/)
		expect(created.membership_id).not.toBe(answered)
		expect(foreign.membership_id).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		)
	})

	it('keeps only what a write changed against the item’s default read, never the example’s other fields', () => {
		const example = {
			membership_id: 'm0',
			name: 'Example',
			role: {
				key: 'member',
				name: 'Member',
			},
		}
		const read = route('GET', 'members/{membership_id}', {
			mocks: {
				default: example,
			},
		})
		const promote = route('POST', 'members/{membership_id}:change-role', {
			mocks: {
				default: {
					...example,
					role: {
						key: 'admin',
						name: 'Admin',
					},
				},
			},
		})
		const state = createDesignState([
			list,
			read,
			promote,
		])

		state.answer(promote, {
			body: {
				role_id: 'r1',
			},
			concretePath: 'members/m1:change-role',
			pathParameters: {
				membership_id: 'm1',
			},
			value: promote.mocks.default,
		})

		expect(
			state.answer(list, {
				body: undefined,
				concretePath: 'members',
				pathParameters: {},
				value: {
					data: [
						{
							membership_id: 'm1',
							name: 'Ana',
							role: {
								key: 'member',
								name: 'Member',
							},
						},
					],
				},
			}),
		).toEqual({
			data: [
				{
					membership_id: 'm1',
					name: 'Ana',
					role: {
						key: 'admin',
						name: 'Admin',
					},
				},
			],
		})
	})

	it('takes out the rows a collection action removes', () => {
		const state = createDesignState(routes)

		state.answer(signOutOthers, {
			body: undefined,
			concretePath: 'sessions:revoke-others',
			pathParameters: {},
			value: undefined,
		})

		expect(
			state.answer(sessions, {
				body: undefined,
				concretePath: 'sessions',
				pathParameters: {},
				value: {
					data: [
						{
							current: true,
							session_id: 's1',
						},
						{
							current: false,
							session_id: 's2',
						},
					],
				},
			}),
		).toEqual({
			data: [
				{
					current: true,
					session_id: 's1',
				},
			],
		})
	})

	it('keeps a singleton’s change, and forgets everything on reset or a scenario change', () => {
		const state = createDesignState(routes)
		const read = () =>
			state.answer(profile, {
				body: undefined,
				concretePath: 'profile',
				pathParameters: {},
				value: {
					locale: 'en',
					name: 'Ana',
				},
			})

		state.answer(updateProfile, {
			body: {
				name: 'Ana Souza',
			},
			concretePath: 'profile',
			pathParameters: {},
			value: undefined,
		})

		expect(read()).toEqual({
			locale: 'en',
			name: 'Ana Souza',
		})

		state.forget(profile)

		expect(read()).toEqual({
			locale: 'en',
			name: 'Ana',
		})

		state.answer(remove, {
			body: undefined,
			concretePath: 'members/m1',
			pathParameters: {
				membership_id: 'm1',
			},
			value: undefined,
		})
		state.reset()

		expect(
			state.answer(list, {
				body: undefined,
				concretePath: 'members',
				pathParameters: {},
				value: page,
			}),
		).toEqual(page)
	})

	it('lays a change over a bare array, and leaves an answer that holds no rows alone', () => {
		const state = createDesignState(routes)
		const listing = (value: unknown) =>
			state.answer(list, {
				body: undefined,
				concretePath: 'members',
				pathParameters: {},
				value,
			})

		state.answer(remove, {
			body: undefined,
			concretePath: 'members/m1',
			pathParameters: {
				membership_id: 'm1',
			},
			value: undefined,
		})

		expect(listing(page.data)).toEqual([
			page.data[1],
		])
		expect(
			listing([
				'm1',
			]),
		).toEqual([
			'm1',
		])
		expect(listing(null)).toBeNull()
	})

	it('lays a nested change field by field, the later write winning, and drops what the item does not have', () => {
		const state = createDesignState(routes)
		const write = (body: unknown) =>
			state.answer(update, {
				body,
				concretePath: 'members/m1',
				pathParameters: {
					membership_id: 'm1',
				},
				value: {
					address: {
						city: 'Fortaleza',
						state: 'CE',
					},
				},
			})

		write({
			address: {
				city: 'Recife',
			},
		})

		expect(
			state.answer(item, {
				body: undefined,
				concretePath: 'members/m1',
				pathParameters: {
					membership_id: 'm1',
				},
				value: {
					address: {
						city: 'Natal',
						number: 7,
						state: 'RN',
					},
				},
			}),
		).toEqual({
			address: {
				city: 'Fortaleza',
				number: 7,
				state: 'CE',
			},
		})
		expect(
			state.answer(item, {
				body: undefined,
				concretePath: 'members/m1',
				pathParameters: {
					membership_id: 'm1',
				},
				value: {
					membership_id: 'm1',
				},
			}),
		).toEqual({
			membership_id: 'm1',
		})
	})

	it('compares a write with what the read’s mock builds, unless that mock is a failure', () => {
		const answered = {
			membership_id: 'm1',
			name: 'Ana',
			role: 'admin',
		}
		const shown = (mock: unknown) => {
			const read = route('GET', 'members/{membership_id}', {
				mocks: {
					default: mock,
				} as ContractRoute['mocks'],
			})
			const state = createDesignState([
				list,
				read,
				changeRole,
			])

			state.answer(changeRole, {
				body: undefined,
				concretePath: 'members/m1:change-role',
				pathParameters: {
					membership_id: 'm1',
				},
				value: answered,
			})

			return state.answer(list, {
				body: undefined,
				concretePath: 'members',
				pathParameters: {},
				value: [
					{
						membership_id: 'm1',
						name: 'Bia',
						role: 'member',
					},
				],
			})
		}

		expect(
			shown(
				(context: {
					pathParameters: {
						membership_id: string
					}
				}) => ({
					...answered,
					membership_id: context.pathParameters.membership_id,
					role: 'member',
				}),
			),
		).toEqual([
			{
				membership_id: 'm1',
				name: 'Bia',
				role: 'admin',
			},
		])
		expect(
			shown({
				failure: true,
			}),
		).toEqual([
			answered,
		])
	})

	it('puts a created row first in a collection whose rows no route addresses, an empty one included', () => {
		const notes = route('GET', 'notes')
		const addNote = route('POST', 'notes')
		const state = createDesignState([
			notes,
			addNote,
		])
		const listing = (value: unknown) =>
			state.answer(notes, {
				body: undefined,
				concretePath: 'notes',
				pathParameters: {},
				value,
			})

		expect(
			state.answer(addNote, {
				body: 'not a row',
				concretePath: 'notes',
				pathParameters: {},
				value: {
					text: 'New',
				},
			}),
		).toEqual({
			text: 'New',
		})
		expect(listing([])).toEqual([
			{
				text: 'New',
			},
		])
		expect(
			listing([
				{
					text: 'Old',
				},
			]),
		).toEqual([
			{
				text: 'New',
			},
			{
				text: 'Old',
			},
		])
	})

	it('hands back what a route with nothing to record answers', () => {
		const state = createDesignState(routes)

		for (const [called, concretePath] of [
			[
				route('POST', 'members:export'),
				'members:export',
			],
			[
				create,
				'members',
			],
			[
				route('DELETE', 'profile'),
				'profile',
			],
			[
				profile,
				'profile',
			],
			[
				item,
				'members/m1',
			],
		] as const) {
			expect(
				state.answer(called, {
					body: undefined,
					concretePath,
					pathParameters: {},
					value: null,
				}),
			).toBeNull()
		}

		expect(
			state.answer(list, {
				body: undefined,
				concretePath: 'members',
				pathParameters: {},
				value: page,
			}),
		).toBe(page)
	})

	it('answers a singleton’s write with the change, adding up two of them', () => {
		const state = createDesignState(routes)
		const write = (body: Record<string, unknown>) =>
			state.answer(updateProfile, {
				body,
				concretePath: 'profile',
				pathParameters: {},
				value: undefined,
			})

		write({
			name: 'Ana Souza',
		})
		write({
			locale: 'pt-BR',
		})

		expect(
			state.answer(profile, {
				body: undefined,
				concretePath: 'profile',
				pathParameters: {},
				value: {
					locale: 'en',
					name: 'Ana',
				},
			}),
		).toEqual({
			locale: 'pt-BR',
			name: 'Ana Souza',
		})
	})

	it('forgets one item collection and keeps the others', () => {
		const state = createDesignState(routes)

		state.answer(remove, {
			body: undefined,
			concretePath: 'members/m1',
			pathParameters: {
				membership_id: 'm1',
			},
			value: undefined,
		})
		state.answer(signOutOthers, {
			body: undefined,
			concretePath: 'sessions:revoke-others',
			pathParameters: {},
			value: undefined,
		})
		state.forget(item)

		const listing = (called: ContractRoute, value: unknown) =>
			state.answer(called, {
				body: undefined,
				concretePath: called.path,
				pathParameters: {},
				value,
			})

		expect(listing(list, page)).toEqual(page)
		expect(
			listing(sessions, [
				{
					current: false,
				},
			]),
		).toEqual([])
	})
})
