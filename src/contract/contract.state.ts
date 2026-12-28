import { randomUUID } from 'node:crypto'

import { generateId, idPrefixOf } from '@turystack/fields/id'

import type { ContractRoute } from '@/contract/contract.types.js'

type Row = Record<string, unknown>

/** What the Design changed in one collection since the last reset. */
type Overlay = {
	/** Rows a create added, newest first. */
	created: Row[]
	/** Fields an update or an action changed, by the row's id. */
	patches: Map<string, Row>
	/** Rows a delete or a removing action took out, by id. */
	removed: Set<string>
	/** Rows a collection's removing action took out: every row whose fields equal these. */
	removedWhere: Row[]
}

/** A request as the state reads it, after the route's mock answered. */
export type DesignStateRequest = {
	body: unknown
	/** The path after the audience, as called: `members/0193…:change-role`. */
	concretePath: string
	pathParameters: Record<string, string>
	value: unknown
}

export type DesignState = {
	/**
	 * What the route answers once the Design's state is applied — a list
	 * without the rows deleted and with the rows created, an item or a
	 * singleton with what was changed — and, on a write, what it records.
	 */
	answer(route: ContractRoute, request: DesignStateRequest): unknown
	/** Forgets what the Design changed in the route's collection: its scenario changed. */
	forget(route: ContractRoute): void
	/** Forgets everything: `/__design/reset`. */
	reset(): void
}

/** A plain object of fields; a `Date` (or any other class instance) is a value, laid over whole. */
function isRow(value: unknown): value is Row {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false
	}

	const prototype = Object.getPrototypeOf(value)

	return prototype === Object.prototype || prototype === null
}

/** The rows of a list's answer: a page's `data`, or the array itself. */
function rowsOf(value: unknown): Row[] | undefined {
	if (Array.isArray(value)) {
		return value.every(isRow) ? value : undefined
	}

	const data = isRow(value) ? value.data : undefined

	return Array.isArray(data) && data.every(isRow) ? data : undefined
}

function withRows(value: unknown, rows: Row[]): unknown {
	return Array.isArray(value)
		? rows
		: {
				...(value as Row),
				data: rows,
			}
}

/**
 * `source`'s fields laid over `target`, only where `target` already has the
 * field; a field both hold as an object is laid field by field.
 */
function overlay(target: Row, source: Row): Row {
	const merged = {
		...target,
	}

	for (const [field, value] of Object.entries(source)) {
		const isKnownField = Object.hasOwn(target, field)

		if (!isKnownField || value === undefined) {
			continue
		}

		const current = target[field]

		merged[field] =
			isRow(current) && isRow(value) ? overlay(current, value) : value
	}

	return merged
}

/** What `changed` holds that `before` does not: the fields a write changed, nested ones field by field. */
function difference(before: Row, changed: Row): Row {
	const fields: Row = {}

	for (const [field, value] of Object.entries(changed)) {
		const previous = before[field]

		if (isRow(previous) && isRow(value)) {
			const nested = difference(previous, value)

			if (Object.keys(nested).length > 0) {
				fields[field] = nested
			}

			continue
		}

		if (JSON.stringify(previous) !== JSON.stringify(value)) {
			fields[field] = value
		}
	}

	return fields
}

/** The path without a custom method's `:verb`: `members/{membership_id}`. */
function baseOf(path: string): string {
	const slash = path.lastIndexOf('/')
	const colon = path.indexOf(':', slash + 1)

	return colon === -1 ? path : path.slice(0, colon)
}

function parentOf(path: string): string {
	const slash = path.lastIndexOf('/')

	return slash === -1 ? '' : path.slice(0, slash)
}

/** The path parameter the base ends on: `membership_id` of `members/{membership_id}`. */
function itemParameterOf(path: string): string | undefined {
	const last = baseOf(path).split('/').at(-1) ?? ''

	return /^\{(\w+)\}$/u.exec(last)?.[1]
}

function scopeOf(route: ContractRoute): string {
	return `v${route.version}/${route.audience}/`
}

/** A template key (`v1/console/members/{membership_id}`) as a pattern of concrete keys. */
function patternOf(template: string): RegExp {
	const source = template
		.replaceAll(/[.*+?^$()|[\]\\]/g, '\\$&')
		.replaceAll(/\\?\{\w+\\?\}/g, '[^/]+')

	return new RegExp(`^${source}$`, 'u')
}

/** Two sets of changes as one, the later winning, nested objects field by field. */
function merge(earlier: Row, later: Row): Row {
	const merged = {
		...earlier,
	}

	for (const [field, value] of Object.entries(later)) {
		const current = merged[field]

		merged[field] =
			isRow(current) && isRow(value) ? merge(current, value) : value
	}

	return merged
}

function matchesAll(row: Row, fields: Row): boolean {
	return Object.entries(fields).every(([field, value]) => row[field] === value)
}

/**
 * The id a created row gets in design mode: a new id of the same table as the
 * one the mock answered (`inv_…` → a fresh `inv_…`, time-ordered like the
 * repository's), so a read of it by path parses. A mock whose id is no table
 * id — a foreign format — gets a UUID.
 */
function freshIdLike(answered: unknown): string {
	const prefix = idPrefixOf(answered)

	if (prefix !== undefined) {
		return generateId(prefix)
	}

	return randomUUID()
}

/**
 * The Design's state, one for the whole contract: what a page created, changed
 * and deleted lives here, keyed by audience, version and collection path, never
 * in a route's mock (`ARC-CTR-15`). A list still answers what its active
 * scenario builds — the schema's examples, or the rows a scenario writes —
 * with the state laid over it: the rows deleted leave, the rows created come
 * first, the rows changed show the change. An item and a singleton
 * (`profile`) show what was changed on them. The collection is the route's
 * path; an item is its collection plus the path parameter, whose name is the
 * id field of the collection's rows.
 */
export function createDesignState(
	routes: readonly ContractRoute[],
): DesignState {
	const overlays = new Map<string, Overlay>()
	const singletons = new Map<string, Row>()
	const idFieldByCollection = new Map<string, string>()

	for (const route of routes) {
		const parameter = itemParameterOf(route.path)

		if (parameter) {
			idFieldByCollection.set(
				`${scopeOf(route)}${parentOf(baseOf(route.path))}`,
				parameter,
			)
		}
	}

	/**
	 * What the read of the same item or singleton answers on its `default`:
	 * what a write's answer is compared with, so only what the write changed
	 * is kept — never the fields its example shares with every other row.
	 */
	const before = (
		route: ContractRoute,
		pathParameters: Record<string, string>,
	): Row | undefined => {
		const read = routes.find(
			(candidate) =>
				candidate.method === 'GET' &&
				candidate.audience === route.audience &&
				candidate.version === route.version &&
				candidate.path === baseOf(route.path),
		)
		const mock = read?.mocks.default
		const value =
			typeof mock === 'function'
				? (mock as (context: unknown) => unknown)({
						body: undefined,
						pathParameters,
						query: {},
						scenario: 'default',
					})
				: mock

		return isRow(value) && value.failure !== true ? value : undefined
	}

	const changesOf = (
		route: ContractRoute,
		request: DesignStateRequest,
	): Row => {
		const body =
			route.method !== 'POST' && isRow(request.body) ? request.body : {}

		if (!isRow(request.value)) {
			return body
		}

		const baseline = before(route, request.pathParameters)

		return {
			...body,
			...(baseline ? difference(baseline, request.value) : request.value),
		}
	}

	const overlayOf = (collection: string): Overlay => {
		const existing = overlays.get(collection)

		if (existing) {
			return existing
		}

		const created: Overlay = {
			created: [],
			patches: new Map(),
			removed: new Set(),
			removedWhere: [],
		}

		overlays.set(collection, created)

		return created
	}

	const patch = (collection: string, id: string, fields: Row) => {
		const changes = overlayOf(collection).patches

		changes.set(id, merge(changes.get(id) ?? {}, fields))
	}

	const listed = (
		template: string,
		collection: string,
		value: unknown,
	): unknown => {
		const rows = rowsOf(value)
		const state = overlays.get(collection)

		if (!(rows && state)) {
			return value
		}

		const idField = idFieldByCollection.get(template)
		const idOf = (row: Row) =>
			idField === undefined ? undefined : String(row[idField])
		const sample = rows[0]
		const kept = rows.filter((row) => {
			const id = idOf(row)
			const isRemoved = id !== undefined && state.removed.has(id)

			return (
				!isRemoved &&
				!state.removedWhere.some((fields) => matchesAll(row, fields))
			)
		})
		const created = state.created
			.filter((row) => {
				const id = idOf(row)

				return !(id !== undefined && state.removed.has(id))
			})
			.map((row) => (sample ? overlay(sample, row) : row))
		const changed = [
			...created,
			...kept,
		].map((row) => {
			const id = idOf(row)
			const fields = id === undefined ? undefined : state.patches.get(id)

			return fields ? overlay(row, fields) : row
		})

		return withRows(value, changed)
	}

	return {
		answer(route, request) {
			const scope = scopeOf(route)
			const base = baseOf(request.concretePath)
			const isAction = base !== request.concretePath
			const parameter = itemParameterOf(route.path)
			const template = `${scope}${baseOf(route.path)}`

			if (parameter) {
				const collection = `${scope}${parentOf(base)}`
				const id = request.pathParameters[parameter] ?? ''

				if (route.method === 'GET') {
					if (!isRow(request.value)) {
						return request.value
					}

					const createdRow = overlays
						.get(collection)
						?.created.find((row) => String(row[parameter]) === id)
					const fields = overlays.get(collection)?.patches.get(id)
					const fromCreated = createdRow
						? overlay(request.value, createdRow)
						: request.value

					return fields ? overlay(fromCreated, fields) : fromCreated
				}

				const removesItem =
					route.method === 'DELETE' || (isAction && route.removes === true)

				if (removesItem) {
					overlayOf(collection).removed.add(id)

					return request.value
				}

				patch(collection, id, changesOf(route, request))

				const fields = overlays.get(collection)?.patches.get(id)

				return fields && isRow(request.value)
					? overlay(request.value, fields)
					: request.value
			}

			const collection = `${scope}${base}`

			if (route.method === 'GET') {
				const isList = rowsOf(request.value) !== undefined
				const fields = singletons.get(collection)

				if (isList) {
					return listed(template, collection, request.value)
				}

				return fields && isRow(request.value)
					? overlay(request.value, fields)
					: request.value
			}

			if (isAction) {
				if (isRow(route.removes)) {
					overlayOf(collection).removedWhere.push(route.removes)
				}

				return request.value
			}

			if (route.method === 'POST' && isRow(request.value)) {
				const idField = idFieldByCollection.get(template)
				const created = {
					...request.value,
					...(isRow(request.body) ? request.body : {}),
					...(idField !== undefined && idField in request.value
						? {
								[idField]: freshIdLike(request.value[idField]),
							}
						: {}),
				}

				overlayOf(collection).created.unshift(created)

				return overlay(request.value, created)
			}

			if (route.method === 'PATCH' || route.method === 'PUT') {
				const fields = merge(
					singletons.get(collection) ?? {},
					changesOf(route, request),
				)

				singletons.set(collection, fields)

				return isRow(request.value)
					? overlay(request.value, fields)
					: request.value
			}

			return request.value
		},

		forget(route) {
			const parameter = itemParameterOf(route.path)
			const base = baseOf(route.path)
			const collection = patternOf(
				`${scopeOf(route)}${parameter ? parentOf(base) : base}`,
			)

			for (const key of [
				...overlays.keys(),
			]) {
				if (collection.test(key)) {
					overlays.delete(key)
				}
			}

			for (const key of [
				...singletons.keys(),
			]) {
				if (collection.test(key)) {
					singletons.delete(key)
				}
			}
		},

		reset() {
			overlays.clear()
			singletons.clear()
		},
	}
}
