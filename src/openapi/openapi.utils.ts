import type { OpenAPIObject } from '@nestjs/swagger'
import { cleanupOpenApiDoc } from 'nestjs-zod'
import { z } from 'zod'

import type { ApiProject } from '@/server.types.js'

import type {
	OperationObject,
	ReferenceObject,
	RequestBodyObject,
	ResponseObject,
	SchemaObject,
} from '@/openapi/openapi.types.js'

/**
 * Registry of named component schemas registered via `@Controller({ schemas })`,
 * keyed by a canonical fingerprint of their JSON Schema. Used to automatically
 * rewrite matching response bodies into `$ref`s — so the SDK generator names
 * the type (and array element types) correctly without per-route annotations.
 */
const componentSchemaRegistry = new Map<string, string>()
const componentSchemas = new Map<string, SchemaObject>()

type SchemaObjectWithLocalDefinitions = SchemaObject & {
	const?: unknown
	$defs?: Record<string, SchemaObject | ReferenceObject>
	definitions?: Record<string, SchemaObject | ReferenceObject>
	exclusiveMaximum?: boolean | number
	exclusiveMinimum?: boolean | number
	nullable?: boolean
	propertyNames?: SchemaObject | ReferenceObject
}

type ComponentsWithRequestBodies = NonNullable<OpenAPIObject['components']> & {
	requestBodies?: Record<string, RequestBodyObject | ReferenceObject>
	responses?: Record<string, ResponseObject | ReferenceObject>
}

type OperationWithRequestBody = OperationObject & {
	requestBody?: RequestBodyObject | ReferenceObject
	responses?: Record<string, ResponseObject | ReferenceObject>
}

/** Schema keywords that say nothing about the wire's shape. */
const PROSE_KEYWORDS = new Set([
	'description',
	'example',
	'examples',
	'readOnly',
	'title',
])

/** Keywords whose value is a schema, or a list of schemas. */
const NESTED_SCHEMAS = new Set([
	'additionalProperties',
	'allOf',
	'anyOf',
	'items',
	'not',
	'oneOf',
	'prefixItems',
])

/**
 * Removes prose from a schema, so structurally equal schemas match.
 *
 * Only where it is a keyword. Under `properties` the keys are field names, and
 * a field called `title` or `description` is part of the shape: dropping it
 * made `title: number` and `title: string` the same schema. Values of `enum`,
 * `default` and the like are data, and are left as they are.
 */
export function stripProse(schema: unknown): unknown {
	const schemaIsArray = Array.isArray(schema)

	if (schemaIsArray) {
		return schema.map(stripProse)
	}

	if (!schema || typeof schema !== 'object') {
		return schema
	}

	const result: Record<string, unknown> = {}

	for (const [key, value] of Object.entries(schema)) {
		const isProse = PROSE_KEYWORDS.has(key)

		if (isProse) {
			continue
		}

		if (key === 'properties' && value && typeof value === 'object') {
			result[key] = Object.fromEntries(
				Object.entries(value).map(([field, property]) => [
					field,
					stripProse(property),
				]),
			)
			continue
		}

		const isNestedSchema = NESTED_SCHEMAS.has(key)

		result[key] = isNestedSchema ? stripProse(value) : value
	}

	return result
}

/** Deterministic, key-sorted stringify for structural comparison. */
export function stableStringify(value: unknown): string {
	const valueIsArray = Array.isArray(value)

	if (valueIsArray) {
		return `[${value.map(stableStringify).join(',')}]`
	}

	if (value && typeof value === 'object') {
		const entries = Object.keys(value as Record<string, unknown>)
			.sort()
			.map(
				(key) =>
					`${JSON.stringify(key)}:${stableStringify(
						(value as Record<string, unknown>)[key],
					)}`,
			)
		return `{${entries.join(',')}}`
	}

	return JSON.stringify(value)
}

export function fingerprint(schema: SchemaObject | ReferenceObject): string {
	return stableStringify(stripProse(schema))
}

function toPascalCase(value: string): string {
	const normalized = value
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/[^a-zA-Z0-9]+/g, ' ')
		.trim()

	if (!normalized) {
		return 'Operation'
	}

	return normalized
		.split(' ')
		.filter(Boolean)
		.map((part) => `${part[0]?.toUpperCase() ?? ''}${part.slice(1)}`)
		.join('')
}

function uniqueComponentName(
	baseName: string,
	components: Record<string, unknown>,
): string {
	let candidate = baseName
	let suffix = 2

	while (candidate in components) {
		candidate = `${baseName}${suffix}`
		suffix += 1
	}

	return candidate
}

/**
 * Registers a named component schema for automatic `$ref` rewriting.
 * Called by the `@Controller({ schemas })` decorator.
 */
export function registerComponentSchema(
	name: string,
	schema: SchemaObject,
): void {
	componentSchemaRegistry.set(fingerprint(schema), name)
	componentSchemas.set(name, schema)
}

/**
 * Adds the registered models and the named schemas the routes reached. A name
 * both publish with two different shapes is refused, as two ids are.
 */
function withRegisteredComponentSchemas(
	document: OpenAPIObject,
): OpenAPIObject {
	if (componentSchemas.size === 0 && namedComponentSchemas.size === 0) {
		return document
	}

	const schemas: SchemaComponents = new Map(componentSchemas)

	for (const [name, schema] of namedComponentSchemas) {
		publishComponent(schemas, name, schema)
	}

	return {
		...document,
		components: {
			...document.components,
			schemas: {
				...(document.components?.schemas ?? {}),
				...Object.fromEntries(schemas),
			},
		},
	}
}

function toComponentRef(
	schema: SchemaObject | ReferenceObject | undefined,
): ReferenceObject | undefined {
	if (!schema || typeof schema !== 'object' || '$ref' in schema) {
		return undefined
	}

	const name = componentSchemaRegistry.get(fingerprint(schema))
	return name
		? {
				$ref: `#/components/schemas/${name}`,
			}
		: undefined
}

/**
 * Rewrites **top-level array** response bodies whose element type matches a
 * registered component schema into `{ type: 'array', items: { $ref } }`.
 *
 * Scoped to arrays because the SDK generator mishandles inline top-level
 * array-of-object responses (collapses them to the element's enum). Object
 * responses already generate correctly inline, so they are left untouched to
 * avoid churning unrelated generated types.
 */
export function applyComponentRefs(document: OpenAPIObject): OpenAPIObject {
	for (const pathItem of Object.values(document.paths ?? {})) {
		for (const operation of Object.values(pathItem ?? {})) {
			if (typeof operation !== 'object' || operation === null) {
				continue
			}

			const responses = (
				operation as {
					responses?: Record<
						string,
						{
							content?: Record<
								string,
								{
									schema?: SchemaObject
								}
							>
						}
					>
				}
			).responses

			for (const response of Object.values(responses ?? {})) {
				const schema = response?.content?.['application/json']?.schema

				if (schema?.type !== 'array' || !schema.items) {
					continue
				}

				const itemRef = toComponentRef(schema.items as SchemaObject)
				if (itemRef) {
					schema.items = itemRef
				}
			}
		}
	}

	return document
}

function applyRequestBodyRefs(document: OpenAPIObject): OpenAPIObject {
	const components = {
		...(document.components ?? {}),
		requestBodies: {
			...((document.components as ComponentsWithRequestBodies | undefined)
				?.requestBodies ?? {}),
		},
	} as ComponentsWithRequestBodies

	for (const [path, pathItem] of Object.entries(document.paths ?? {})) {
		for (const [method, operation] of Object.entries(pathItem ?? {})) {
			if (typeof operation !== 'object' || operation === null) {
				continue
			}

			const operationWithBody = operation as OperationWithRequestBody
			const requestBody = operationWithBody.requestBody

			if (
				!requestBody ||
				typeof requestBody !== 'object' ||
				'$ref' in requestBody
			) {
				continue
			}

			const operationId =
				typeof operationWithBody.operationId === 'string'
					? operationWithBody.operationId
					: `${method} ${path}`
			const componentName = uniqueComponentName(
				`${toPascalCase(operationId)}RequestBody`,
				components.requestBodies ?? {},
			)

			components.requestBodies ??= {}
			components.requestBodies[componentName] = requestBody
			operationWithBody.requestBody = {
				$ref: `#/components/requestBodies/${componentName}`,
			}
		}
	}

	return {
		...document,
		components,
	}
}

function applyResponseRefs(document: OpenAPIObject): OpenAPIObject {
	const components = {
		...(document.components ?? {}),
		responses: {
			...((document.components as ComponentsWithRequestBodies | undefined)
				?.responses ?? {}),
		},
	} as ComponentsWithRequestBodies

	for (const [path, pathItem] of Object.entries(document.paths ?? {})) {
		for (const [method, operation] of Object.entries(pathItem ?? {})) {
			if (typeof operation !== 'object' || operation === null) {
				continue
			}

			const operationWithResponses = operation as OperationWithRequestBody
			const responses = operationWithResponses.responses ?? {}
			const operationId =
				typeof operationWithResponses.operationId === 'string'
					? operationWithResponses.operationId
					: `${method} ${path}`

			for (const [status, response] of Object.entries(responses)) {
				if (!response || typeof response !== 'object' || '$ref' in response) {
					continue
				}

				const componentName = uniqueComponentName(
					`${toPascalCase(operationId)}${status}Response`,
					components.responses ?? {},
				)

				components.responses ??= {}
				components.responses[componentName] = response
				responses[status] = {
					$ref: `#/components/responses/${componentName}`,
				}
			}
		}
	}

	return {
		...document,
		components,
	}
}

function decodeJsonPointerSegment(segment: string): string {
	return segment.replace(/~1/g, '/').replace(/~0/g, '~')
}

function getLocalDefinitionName(reference: string): string | undefined {
	const localDefinitionPrefixes = [
		'#/$defs/',
		'#/definitions/',
	] as const
	const prefix = localDefinitionPrefixes.find((item) =>
		reference.startsWith(item),
	)

	if (!prefix) {
		return undefined
	}

	const [definitionName] = reference.slice(prefix.length).split('/')
	return decodeJsonPointerSegment(definitionName ?? '')
}

function resolveLocalDefinitionRefs(
	schema: SchemaObject | ReferenceObject,
	parentDefinitions: Record<string, SchemaObject | ReferenceObject> = {},
	visitedDefinitionNames: string[] = [],
): SchemaObject | ReferenceObject {
	// A list inside a list (`examples: [['a']]`) stays a list, not `{ 0: 'a' }`.
	if (Array.isArray(schema)) {
		return schema.map((item: unknown) =>
			item && typeof item === 'object'
				? resolveLocalDefinitionRefs(
						item as SchemaObject | ReferenceObject,
						parentDefinitions,
						visitedDefinitionNames,
					)
				: item,
		) as unknown as SchemaObject
	}

	const schemaWithDefinitions = schema as SchemaObjectWithLocalDefinitions
	const localDefinitions = {
		...parentDefinitions,
		...(schemaWithDefinitions.$defs ?? {}),
		...(schemaWithDefinitions.definitions ?? {}),
	}

	if ('$ref' in schema && typeof schema.$ref === 'string') {
		const definitionName = getLocalDefinitionName(schema.$ref)
		const definition = definitionName && localDefinitions[definitionName]

		if (definitionName && definition) {
			const alreadyVisited = visitedDefinitionNames.includes(definitionName)

			if (alreadyVisited) {
				return {}
			}

			const siblingSchema = Object.fromEntries(
				Object.entries(schema).filter(([key]) => key !== '$ref'),
			) as SchemaObject

			return {
				...(resolveLocalDefinitionRefs(definition, localDefinitions, [
					...visitedDefinitionNames,
					definitionName,
				]) as SchemaObject),
				...(resolveLocalDefinitionRefs(
					siblingSchema,
					localDefinitions,
					visitedDefinitionNames,
				) as SchemaObject),
			}
		}
	}

	return Object.fromEntries(
		Object.entries(schema).flatMap(([key, value]) => {
			if (key === '$defs' || key === 'definitions') {
				return []
			}

			const valueIsArray = Array.isArray(value)

			if (valueIsArray) {
				return [
					[
						key,
						value.map((item) =>
							item && typeof item === 'object'
								? resolveLocalDefinitionRefs(
										item as SchemaObject | ReferenceObject,
										localDefinitions,
										visitedDefinitionNames,
									)
								: item,
						),
					],
				]
			}

			if (value && typeof value === 'object') {
				return [
					[
						key,
						resolveLocalDefinitionRefs(
							value as SchemaObject | ReferenceObject,
							localDefinitions,
							visitedDefinitionNames,
						),
					],
				]
			}

			return [
				[
					key,
					value,
				],
			]
		}),
	) as SchemaObject | ReferenceObject
}

/** The types a schema's `type` names, `'null'` included. */
function typesOf(schema: SchemaObject | ReferenceObject): string[] {
	if ('$ref' in schema) {
		return []
	}

	const type = (schema as SchemaObject).type as string | string[] | undefined

	if (Array.isArray(type)) {
		return [
			...type,
		]
	}

	return typeof type === 'string'
		? [
				type,
			]
		: []
}

/**
 * Whether a branch of a union is `null` and nothing else: `type: 'null'`,
 * `type: ['null']`, or the `{ nullable: true }` an OpenAPI 3.0 generator
 * writes for it.
 */
function isNullBranch(schema: SchemaObject | ReferenceObject): boolean {
	if ('$ref' in schema) {
		return false
	}

	const types = typesOf(schema)
	const typeIsOnlyNull = types.length === 1 && types[0] === 'null'
	const keys = Object.keys(schema)
	const holdsOnlyNullable =
		(schema as SchemaObjectWithLocalDefinitions).nullable === true &&
		keys.every((key) => key === 'nullable')

	return typeIsOnlyNull || holdsOnlyNullable
}

/**
 * Whether a schema accepts `null`, in any of the ways a document says it:
 * `'null'` among its types, a `null` branch of its `anyOf`/`oneOf`, `null`
 * in its `enum`, or OpenAPI 3.0's `nullable: true`. A `$ref` alone is never
 * nullable: the named schema decides, and a nullable use of one is an
 * `anyOf` with a `null` branch.
 *
 * @example
 * isNullableSchema({ type: ['string', 'null'] })                          // true
 * isNullableSchema({ anyOf: [{ $ref: '#/components/schemas/A' }, { type: 'null' }] }) // true
 * isNullableSchema({ type: 'string' })                                    // false
 */
export function isNullableSchema(
	schema: SchemaObject | ReferenceObject | undefined,
): boolean {
	if (!schema || '$ref' in schema) {
		return false
	}

	const object = schema as SchemaObjectWithLocalDefinitions
	const branches = [
		...(object.anyOf ?? []),
		...(object.oneOf ?? []),
	]

	return (
		object.nullable === true ||
		typesOf(object).includes('null') ||
		(Array.isArray(object.enum) && object.enum.includes(null)) ||
		branches.some((branch) => isNullBranch(branch))
	)
}

/**
 * Whether a schema is `{ type: <one type> }` and nothing more, the branch
 * `z.union([z.string(), z.number()])` writes: such branches join into one
 * `type` list.
 */
function isBareTypeBranch(schema: SchemaObject | ReferenceObject): boolean {
	if ('$ref' in schema) {
		return false
	}

	const keys = Object.keys(schema)

	return (
		keys.length === 1 &&
		keys[0] === 'type' &&
		typeof (schema as SchemaObject).type === 'string'
	)
}

/** Adds `'null'` to a typed schema's `type`, and to its `enum` when it has one. */
function addNullType(schema: SchemaObjectWithLocalDefinitions): void {
	const types = typesOf(schema).filter((type) => type !== 'null')

	;(
		schema as {
			type?: unknown
		}
	).type = [
		...types,
		'null',
	]

	if (Array.isArray(schema.enum) && !schema.enum.includes(null)) {
		schema.enum = [
			...schema.enum,
			null,
		]
	}
}

const NULL_BRANCH = {
	type: 'null',
} as unknown as SchemaObject

/**
 * Keywords that describe the field, not its shape: when a nullable schema
 * becomes `anyOf: [shape, null]` they stay outside, where a generator reads
 * them for the property (`default`, `description`, `deprecated`…).
 */
const FIELD_KEYWORDS = [
	'default',
	'deprecated',
	'description',
	'example',
	'examples',
	'readOnly',
	'title',
	'writeOnly',
] as const

/** `{ …field keywords, anyOf: [shape, { type: 'null' }] }` in place of the schema. */
function wrapWithNullBranch(schema: SchemaObjectWithLocalDefinitions): void {
	const record = schema as Record<string, unknown>
	const field = Object.fromEntries(
		FIELD_KEYWORDS.filter((name) => record[name] !== undefined).map((name) => [
			name,
			record[name],
		]),
	)
	const shape = Object.fromEntries(
		Object.entries(record).filter(
			([name]) => !(FIELD_KEYWORDS as readonly string[]).includes(name),
		),
	)

	for (const name of Object.keys(record)) {
		delete record[name]
	}

	Object.assign(schema, field, {
		anyOf: [
			shape,
			NULL_BRANCH,
		],
	})
}

/**
 * A nullable array item as `anyOf: [shape, { type: 'null' }]`, never as a
 * type list: Kubb 4 drops the `| null` of `items: { type: ['string', 'null'] }`
 * from the TypeScript type (`string[]`) and keeps it from an `anyOf`
 * (`(string | null)[]`). Both spellings are 3.1; this one survives the
 * generator.
 */
function nullableItemAsUnion(schema: SchemaObjectWithLocalDefinitions): void {
	const types = typesOf(schema)
	const nonNull = types.filter((type) => type !== 'null')
	const isTypedNullable = types.includes('null') && nonNull.length > 0

	if (!isTypedNullable) {
		return
	}

	;(
		schema as {
			type?: unknown
		}
	).type = nonNull.length === 1 ? nonNull[0] : nonNull

	if (Array.isArray(schema.enum)) {
		schema.enum = schema.enum.filter((value) => value !== null)
	}

	wrapWithNullBranch(schema)
}

/**
 * Writes a nullable schema the way OpenAPI 3.1 (JSON Schema 2020-12) says it,
 * one spelling for each case, whichever Zod or generator produced it:
 *
 * - a typed schema lists `'null'` among its types — `type: ['string', 'null']`
 *   — and, when it is an `enum`, lists `null` among its values too, or the
 *   enum would refuse it;
 * - a `$ref`, or a union of several shapes, keeps an `anyOf`/`oneOf` with a
 *   `{ type: 'null' }` branch;
 * - a union of bare types joins into one `type` list.
 *
 * OpenAPI 3.0's `nullable` is not a 3.1 keyword and never stays. Zod 4.4
 * writes `anyOf: [{ type: 'string' }, { type: 'null' }]` and Zod 4.6
 * `type: ['string', 'null']`: both end as the second, so a document does not
 * change with the Zod a project resolves.
 */
function normalizeNullable(schema: SchemaObjectWithLocalDefinitions): void {
	let nullable = schema.nullable === true

	delete schema.nullable

	for (const key of [
		'anyOf',
		'oneOf',
	] as const) {
		const variants = schema[key]

		if (!variants) {
			continue
		}

		const hasNullVariant = variants.some((item) => isNullBranch(item))

		if (!hasNullVariant) {
			continue
		}

		nullable = false

		let nonNullVariants = variants.filter((item) => !isNullBranch(item))
		const [onlyVariant] = nonNullVariants
		const onlyVariantIsPlainUnion =
			nonNullVariants.length === 1 &&
			!('$ref' in onlyVariant) &&
			Object.keys(onlyVariant).every((name) => name === key)

		if (onlyVariantIsPlainUnion) {
			nonNullVariants = (onlyVariant as SchemaObject)[key] as Array<
				SchemaObject | ReferenceObject
			>
		}

		const schemaHasType = schema.type !== undefined

		if (nonNullVariants.length === 0) {
			delete schema[key]
			;(
				schema as {
					type?: unknown
				}
			).type = 'null'
			continue
		}

		const joinsIntoTypeList =
			!schemaHasType &&
			nonNullVariants.length > 1 &&
			nonNullVariants.every((item) => isBareTypeBranch(item))

		if (joinsIntoTypeList) {
			delete schema[key]
			;(
				schema as {
					type?: unknown
				}
			).type = [
				...new Set(
					nonNullVariants.map((item) => (item as SchemaObject).type as string),
				),
				'null',
			]
			continue
		}

		const [single] = nonNullVariants
		const mergesIntoParent =
			!schemaHasType &&
			nonNullVariants.length === 1 &&
			!('$ref' in single) &&
			typesOf(single).length > 0

		if (!mergesIntoParent) {
			schema[key] = [
				...nonNullVariants,
				NULL_BRANCH,
			]
			continue
		}

		delete schema[key]

		const parent = {
			...schema,
		}

		for (const name of Object.keys(schema)) {
			delete (schema as Record<string, unknown>)[name]
		}

		Object.assign(schema, single, parent)
		addNullType(schema)
	}

	if (typesOf(schema).includes('null') && schema.type !== 'null') {
		addNullType(schema)
	}

	if (!nullable) {
		return
	}

	if (schema.type !== undefined) {
		addNullType(schema)
		return
	}

	const union = schema.anyOf ? 'anyOf' : schema.oneOf ? 'oneOf' : undefined

	if (union) {
		schema[union] = [
			...(schema[union] ?? []),
			NULL_BRANCH,
		]
		return
	}

	const ref = (schema as unknown as ReferenceObject).$ref

	if (ref !== undefined || schema.allOf) {
		wrapWithNullBranch(schema)
		return
	}

	const isEmpty = Object.keys(schema).length === 0

	if (isEmpty) {
		;(
			schema as {
				type?: unknown
			}
		).type = 'null'
	}
}

/**
 * Recursively writes a schema the way the OpenAPI 3.1 document publishes it,
 * and removes noisy properties for cleaner output: `propertyNames`, and the
 * ±`MAX_SAFE_INTEGER` bounds `.int()` adds. `const` becomes a one-value
 * `enum`, an exclusive bound is the 3.1 number (`exclusiveMinimum: 0`, never
 * 3.0's `true` beside `minimum`), and `null` is spelled as
 * {@link normalizeNullable} says.
 * `pattern` stays: it is a field's rule, and the SDK generator turns it into
 * the client's `.regex()`. The patterns that are noise or wrong never get here,
 * {@link toJsonSchema} drops them while it still sees the Zod schema.
 * Only those two values go. A real bound stays, a `.min(1)` included: the
 * contract is compared through this output, so `limit` up to 50 and up to 100
 * have to read as different.
 */
export function cleanSchema(schema: SchemaObject): SchemaObject {
	const schemaWithoutLocalDefinitions = resolveLocalDefinitionRefs(schema)
	const cleaned = {
		...schemaWithoutLocalDefinitions,
	} as SchemaObjectWithLocalDefinitions & {
		$schema?: string
		id?: string
	}

	delete cleaned.$schema
	// Zod writes the `.meta({ id })` too; the component's name already says it.
	delete cleaned.id
	delete cleaned.$defs
	delete cleaned.definitions
	delete cleaned.propertyNames

	if (cleaned.const !== undefined) {
		cleaned.enum ??= [
			cleaned.const,
		]
		delete cleaned.const
	}

	// `SchemaObject` types the bounds as 3.0's boolean; 3.1 writes the number.
	const bounds = cleaned as {
		exclusiveMaximum?: boolean | number
		exclusiveMinimum?: boolean | number
	}

	if (bounds.exclusiveMinimum === true && cleaned.minimum !== undefined) {
		bounds.exclusiveMinimum = cleaned.minimum
		delete cleaned.minimum
	}

	if (bounds.exclusiveMaximum === true && cleaned.maximum !== undefined) {
		bounds.exclusiveMaximum = cleaned.maximum
		delete cleaned.maximum
	}

	if (typeof bounds.exclusiveMinimum === 'boolean') {
		delete bounds.exclusiveMinimum
	}

	if (typeof bounds.exclusiveMaximum === 'boolean') {
		delete bounds.exclusiveMaximum
	}

	if (cleaned.maximum === Number.MAX_SAFE_INTEGER) {
		delete cleaned.maximum
	}

	if (cleaned.minimum === Number.MIN_SAFE_INTEGER) {
		delete cleaned.minimum
	}

	if (cleaned.properties) {
		cleaned.properties = Object.fromEntries(
			Object.entries(cleaned.properties).map(([key, value]) => [
				key,
				cleanSchema(value as SchemaObject),
			]),
		)
	}

	if (cleaned.items) {
		cleaned.items = cleanSchema(cleaned.items as SchemaObject)
		nullableItemAsUnion(cleaned.items as SchemaObjectWithLocalDefinitions)
	}

	if (cleaned.allOf) {
		cleaned.allOf = cleaned.allOf.map((item: SchemaObject | ReferenceObject) =>
			cleanSchema(item as SchemaObject),
		)
	}

	if (cleaned.anyOf) {
		cleaned.anyOf = cleaned.anyOf.map((item: SchemaObject | ReferenceObject) =>
			cleanSchema(item as SchemaObject),
		)
	}

	if (cleaned.oneOf) {
		cleaned.oneOf = cleaned.oneOf.map((item: SchemaObject | ReferenceObject) =>
			cleanSchema(item as SchemaObject),
		)
	}

	normalizeNullable(cleaned)

	return cleaned
}

/**
 * The Zod formats a client validates by name, as JSON Schema defines them
 * (`url` publishes as `uri`). The regular expression Zod prints beside one of
 * these says the format a second time, in a few hundred characters. `guid`,
 * `nanoid`, `cuid`, `e164` and the rest are not here: their `format` is a name
 * no client knows, so their pattern is the only rule a client can read.
 */
const FORMATS_CLIENTS_KNOW = new Set([
	'date',
	'datetime',
	'duration',
	'email',
	'ipv4',
	'ipv6',
	'url',
	'uuid',
])

/** The formats JSON Schema spells in another way than Zod. */
const JSON_SCHEMA_FORMAT: Record<string, string> = {
	datetime: 'date-time',
	guid: 'uuid',
	json_string: 'json-string',
	url: 'uri',
}

/**
 * Names of Zod's own string checks, not formats. Chained after a format one of
 * them takes its place in `format`; the `pattern` beside it says the rule.
 */
const CHECK_NAMES = new Set([
	'ends_with',
	'includes',
	'lowercase',
	'regex',
	'starts_with',
	'uppercase',
])

/**
 * Flags a JSON Schema `pattern` cannot carry and whose loss changes the rule.
 * `u` only changes it when the source uses what needs `u` (`\p{…}`, `\u{…}`).
 */
const MEANING_FLAGS = /[imsv]/
const UNICODE_ESCAPES = /\\[pP]\{|\\u\{/

type StringFormatDefinition = {
	check?: string
	format?: string
	pattern?: RegExp
}

type OverrideContext = Parameters<
	NonNullable<NonNullable<Parameters<typeof z.toJSONSchema>[1]>['override']>
>[0]

function isPatternOnly(schema: unknown): schema is {
	pattern: string
} {
	if (!schema || typeof schema !== 'object') {
		return false
	}

	const pattern = (
		schema as {
			pattern?: unknown
		}
	).pattern

	if (typeof pattern !== 'string') {
		return false
	}

	const holdsOnlyPatternAndType = Object.keys(schema).every(
		(key) => key === 'pattern' || key === 'type',
	)

	return holdsOnlyPatternAndType
}

/** What a string schema was built with: its own format, then its checks. */
function stringDefinitions(
	zodSchema: OverrideContext['zodSchema'],
): StringFormatDefinition[] {
	const definition = zodSchema._zod.def as StringFormatDefinition & {
		checks?: Array<{
			_zod: {
				def: StringFormatDefinition
			}
		}>
	}

	return [
		definition,
		...(definition.checks ?? []).map((check) => check._zod.def),
	]
}

function jsonSchemaFormat({
	format,
}: StringFormatDefinition): string | undefined {
	return format && (JSON_SCHEMA_FORMAT[format] ?? format)
}

/** Puts back the format a chained check took the place of, or leaves none. */
function publishFormat({ jsonSchema, zodSchema }: OverrideContext): void {
	if (!CHECK_NAMES.has(jsonSchema.format ?? '')) {
		return
	}

	const definition = stringDefinitions(zodSchema).find(
		({ format }) => format && !CHECK_NAMES.has(format),
	)
	const format = definition && jsonSchemaFormat(definition)

	if (format) {
		jsonSchema.format = format
	} else {
		delete jsonSchema.format
	}
}

/**
 * The regular expressions of a string schema the document must not print:
 * the one Zod adds for a format clients know (only while `format` is printed
 * too), and any whose flags the printed source would silently drop.
 */
function unpublishablePatterns(
	zodSchema: OverrideContext['zodSchema'],
	format: unknown,
): Set<string> {
	const { bag } = zodSchema._zod as {
		bag: {
			patterns?: Set<RegExp>
		}
	}
	const sources = new Set<string>()
	const definitions = stringDefinitions(zodSchema)

	if (typeof format === 'string') {
		for (const definition of definitions) {
			const isKnownFormat =
				FORMATS_CLIENTS_KNOW.has(definition.format ?? '') &&
				jsonSchemaFormat(definition) === format

			if (
				definition.check === 'string_format' &&
				definition.pattern &&
				isKnownFormat
			) {
				sources.add(definition.pattern.source)
			}
		}
	}

	// Zod 4.6 left the bag empty; the checks hold the patterns in every version.
	const patterns = [
		...(bag.patterns ?? []),
		...definitions.flatMap(({ pattern }) => pattern ?? []),
	]

	for (const pattern of patterns) {
		const hasMeaningFlag = MEANING_FLAGS.test(pattern.flags)
		const isUnicode = pattern.flags.includes('u')
		const hasUnicodeEscape = UNICODE_ESCAPES.test(pattern.source)

		if (hasMeaningFlag || (isUnicode && hasUnicodeEscape)) {
			sources.add(pattern.source)
		}
	}

	return sources
}

/**
 * Keeps a string's `pattern` in the document, minus what {@link
 * unpublishablePatterns} names. Removed from `pattern` or from the `allOf` Zod
 * writes when a string has several; a lone survivor of `allOf` becomes the
 * `pattern`. A `pattern` from `.meta()` has no Zod regex behind it and stays.
 */
function publishPatterns({ jsonSchema, zodSchema }: OverrideContext): void {
	if (zodSchema._zod.def.type !== 'string') {
		return
	}

	publishFormat({
		jsonSchema,
		zodSchema,
	} as OverrideContext)

	const unpublishable = unpublishablePatterns(zodSchema, jsonSchema.format)

	if (unpublishable.size === 0) {
		return
	}

	const ownPattern = jsonSchema.pattern

	if (typeof ownPattern === 'string') {
		const ownPatternIsUnpublishable = unpublishable.has(ownPattern)

		if (ownPatternIsUnpublishable) {
			delete jsonSchema.pattern
		}
	}

	const allOf = jsonSchema.allOf
	const allOfIsList = Array.isArray(allOf)

	if (!allOfIsList) {
		return
	}

	const kept = allOf.filter((item) => {
		const itemIsPatternOnly = isPatternOnly(item)

		if (!itemIsPatternOnly) {
			return true
		}

		const itemIsUnpublishable = unpublishable.has(item.pattern)

		return !itemIsUnpublishable
	})
	const firstKept = kept[0]
	const firstKeptIsPatternOnly = isPatternOnly(firstKept)

	if (kept.length === 0) {
		delete jsonSchema.allOf
	} else if (
		kept.length === 1 &&
		firstKeptIsPatternOnly &&
		jsonSchema.pattern === undefined
	) {
		jsonSchema.pattern = firstKept.pattern
		delete jsonSchema.allOf
	} else {
		jsonSchema.allOf = kept
	}
}

/**
 * An optional key inherits the `default` of the schema it wraps, and a
 * `.partial()` body then promises a value for a key the server leaves as it
 * was. The `default` stays only where leaving the key out really yields it.
 */
function publishOptionalDefault({
	jsonSchema,
	zodSchema,
}: OverrideContext): void {
	if (zodSchema._zod.def.type !== 'optional' || !('default' in jsonSchema)) {
		return
	}

	const whenLeftOut = zodSchema._zod.run(
		{
			issues: [],
			value: undefined,
		},
		{
			async: false,
		},
	) as {
		value?: unknown
	}

	if (whenLeftOut.value === undefined) {
		delete jsonSchema.default
	}
}

/**
 * Marks a `z.discriminatedUnion` with the property its variants are told apart
 * by. The `mapping` needs the variants' component names, so {@link
 * publishDiscriminators} writes it once the names exist.
 */
function markDiscriminator({ jsonSchema, zodSchema }: OverrideContext): void {
	const definition = zodSchema._zod.def as {
		discriminator?: unknown
		type: string
	}

	if (definition.type !== 'union') {
		return
	}

	if (typeof definition.discriminator !== 'string') {
		return
	}

	jsonSchema.discriminator = {
		propertyName: definition.discriminator,
	}
}

/**
 * The output side says what the server answers, never what it refuses: Zod
 * closes every object it writes (`additionalProperties: false`), and an SDK that
 * reads that as a strict object throws on a field the server adds tomorrow. The
 * input side keeps it, since a `.strict()` body does refuse an unknown key.
 */
function openOutputObject({ jsonSchema }: OverrideContext): void {
	if (jsonSchema.additionalProperties === false) {
		delete jsonSchema.additionalProperties
	}
}

/**
 * A `Date` has no JSON Schema, so Zod writes an empty one: a client generated
 * from it reads `unknown`. What the client receives is the string the response
 * becomes on the wire, `Date.prototype.toJSON()`, an ISO 8601 `date-time`, so
 * the output side says that.
 *
 * The input side says what the server accepts, and the server reads a request
 * as parsed JSON (`@Request` runs `safeParse` on it): a string, never a `Date`.
 * `z.coerce.date()` turns that string into one, so it takes a `date-time`; a
 * plain `z.date()` refuses every JSON value, which no schema can say, and it
 * stays empty. A date a client sends is `z.coerce.date()` or `z.iso.datetime()`.
 */
function publishDateAsWireString(
	{ jsonSchema, zodSchema }: OverrideContext,
	io: 'input' | 'output',
): void {
	const definition = zodSchema._zod.def as {
		coerce?: boolean
		type: string
	}

	if (definition.type !== 'date') {
		return
	}

	const serverReadsString = io === 'output' || definition.coerce === true

	if (!serverReadsString) {
		return
	}

	jsonSchema.type = 'string'
	jsonSchema.format = 'date-time'
}

/** `#/$defs/<key>` keys Zod makes up for a cycle or a reuse, never an `id`. */
const GENERATED_DEFINITION = /^__schema\d+$/

type Conversion = {
	jsonSchema: SchemaObjectWithLocalDefinitions
	/** The schema behind each `.meta({ id })` the conversion reached. */
	schemasById: Map<string, z.core.$ZodType>
}

function convert(schema: z.core.$ZodType, io: 'input' | 'output'): Conversion {
	const schemasById = new Map<string, z.core.$ZodType>()
	const jsonSchema = z.toJSONSchema(schema, {
		io,
		override: (context) => {
			publishPatterns(context)
			publishOptionalDefault(context)
			markDiscriminator(context)
			publishDateAsWireString(context, io)

			if (io === 'output') {
				openOutputObject(context)
			}

			const id = idOf(context.zodSchema)

			if (id !== undefined) {
				schemasById.set(id, context.zodSchema)
			}
		},
		unrepresentable: 'any',
	}) as SchemaObjectWithLocalDefinitions

	return {
		jsonSchema,
		schemasById,
	}
}

/** The `id` a schema was given with `.meta({ id })`; a clone of it has none. */
function idOf(schema: z.core.$ZodType): string | undefined {
	const id = z.globalRegistry.get(schema)?.id

	return typeof id === 'string' ? id : undefined
}

/**
 * Converts a Zod schema with every named schema written in place: the shape a
 * check reads (is the response an object, which values does `?action=` take),
 * never what a document publishes. {@link toJsonSchema} is the published one.
 */
export function toInlineJsonSchema(
	schema: z.core.$ZodType,
	io: 'input' | 'output' = 'output',
): SchemaObject {
	return cleanSchema(convert(schema, io).jsonSchema)
}

const sidesAgreeCache = new WeakMap<z.core.$ZodType, boolean>()

/**
 * Whether a named schema reads the same as a request and as a response, all
 * the way down. A `.default()` is optional on the way in and present on the way
 * out, so one name cannot hold both: the input side becomes `<id>Input`.
 */
function sidesAgree(schema: z.core.$ZodType): boolean {
	const cached = sidesAgreeCache.get(schema)

	if (cached !== undefined) {
		return cached
	}

	const input = stableStringify(toInlineJsonSchema(schema, 'input'))
	const output = stableStringify(toInlineJsonSchema(schema, 'output'))
	const agree = input === output

	sidesAgreeCache.set(schema, agree)

	return agree
}

/** The named schemas a document publishes in `components.schemas`, by name. */
export type SchemaComponents = Map<string, SchemaObject>

/**
 * The named schemas the routes of this process publish: every `.meta({ id })`
 * a `@Route` reaches. {@link createOpenApiDocument} adds them to the document.
 *
 * An id names one schema **per document**, and a `@Route` does not know, when
 * it is decorated, which document (audience) it goes to: its class decorator
 * runs after it. So this pool keeps every shape an id was given, each under
 * its own key — the first under the id itself (`Product`), another under
 * `Product__v2` — and each document, once assembled, publishes the one it
 * reaches under the id ({@link publishComponentNames}). Two shapes of one id in
 * one document are refused there.
 */
const namedComponentSchemas: SchemaComponents = new Map()

/** One shape an id was given in this process, and the key it is pooled under. */
type ComponentVariant = {
	/** The shape with everything it reaches, so a nested difference tells. */
	closure: string
	key: string
}

/** Every shape of each id in {@link namedComponentSchemas}, by id. */
const componentVariants = new Map<string, ComponentVariant[]>()

/** The id each key of {@link namedComponentSchemas} publishes. */
const componentIdOfKey = new Map<string, string>()

/** The id a pooled key stands for: `Product__v2` → `Product`. */
function componentIdOf(key: string): string {
	return componentIdOfKey.get(key) ?? key
}

/**
 * Whether `schema` is the `$ref` {@link toJsonSchema} writes for the id `id`,
 * whichever key the process pool holds that shape under (`Product__v2`).
 */
export function refersToComponent(schema: unknown, id: string): boolean {
	const reference = (schema as ReferenceObject | undefined)?.$ref
	const isComponentReference =
		typeof reference === 'string' &&
		reference.startsWith(COMPONENT_SCHEMA_PREFIX)

	return (
		isComponentReference &&
		componentIdOf(reference.slice(COMPONENT_SCHEMA_PREFIX.length)) === id
	)
}

export const COMPONENT_SCHEMA_PREFIX = '#/components/schemas/'

/**
 * Adds one named schema to one document's map. An `id` names one schema: a
 * second, different schema under the same name is refused here, at
 * definition, instead of one of the two silently winning in the document.
 */
function publishComponent(
	components: SchemaComponents,
	name: string,
	schema: SchemaObject,
): void {
	const existing = components.get(name)

	if (existing && stableStringify(existing) !== stableStringify(schema)) {
		throw new Error(
			`[openapi] two different schemas publish the component '${name}' — an id names one schema: reuse the schema that holds it, or give the other its own .meta({ id })`,
		)
	}

	components.set(name, schema)
}

/**
 * Rewrites every `$ref`, and every value of a discriminator's `mapping` — a
 * reference too, written as a plain string.
 */
function rewriteReferences(
	value: unknown,
	rewrite: (reference: string) => string,
): unknown {
	const valueIsArray = Array.isArray(value)

	if (valueIsArray) {
		return value.map((item) => rewriteReferences(item, rewrite))
	}

	if (!value || typeof value !== 'object') {
		return value
	}

	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => {
			if (key === '$ref' && typeof item === 'string') {
				return [
					key,
					rewrite(item),
				]
			}

			const mapping =
				key === 'discriminator' && item && typeof item === 'object'
					? (
							item as {
								mapping?: unknown
							}
						).mapping
					: undefined

			if (mapping && typeof mapping === 'object') {
				return [
					key,
					{
						...item,
						mapping: Object.fromEntries(
							Object.entries(mapping).map(([value, reference]) => [
								value,
								typeof reference === 'string' ? rewrite(reference) : reference,
							]),
						),
					},
				]
			}

			return [
				key,
				rewriteReferences(item, rewrite),
			]
		}),
	)
}

/** Renames the component schemas a value refers to: `rename(name)`. */
function renameComponentReferences(
	value: unknown,
	rename: (name: string) => string,
): unknown {
	return rewriteReferences(value, (reference) => {
		const name = componentNameOf(reference)

		return name === undefined
			? reference
			: `${COMPONENT_SCHEMA_PREFIX}${rename(name)}`
	})
}

const COMPONENT_REFERENCE = /"#\/components\/schemas\/([^"]+)"/g

/** The component schemas a value names directly, in a `$ref` or a mapping. */
function componentNamesIn(value: unknown): string[] {
	return [
		...JSON.stringify(value ?? {}).matchAll(COMPONENT_REFERENCE),
	].map((match) => match[1] as string)
}

/**
 * Every name the `roots` reach, through the schemas `schemas` holds: a
 * component that names others (`Role` → `RoleKind`) reaches them too.
 */
function reachedComponents(
	roots: Iterable<string>,
	schemas: Readonly<Record<string, unknown>>,
): Set<string> {
	const reached = new Set<string>()
	const pending = [
		...roots,
	]

	while (pending.length > 0) {
		const name = pending.pop() as string

		if (reached.has(name)) {
			continue
		}

		reached.add(name)
		pending.push(...componentNamesIn(schemas[name]))
	}

	return reached
}

/**
 * The key each id of one conversion is pooled under in
 * {@link namedComponentSchemas}: the key of the shape already pooled when it
 * is the same all the way down, else a new one — the id itself while free,
 * then `<id>__v2`, `<id>__v3`.
 *
 * A shape is compared with everything it reaches: two `Product`s that read the
 * same but whose `ProductStatus` differs are two shapes, or the second would
 * point at the first one's status.
 */
function poolKeysOf(
	definitions: ReadonlyMap<string, SchemaObject>,
): Map<string, string> {
	const schemas = Object.fromEntries(definitions)
	const keys = new Map<string, string>()

	for (const name of definitions.keys()) {
		const closure = stableStringify(
			[
				...reachedComponents(
					[
						name,
					],
					schemas,
				),
			]
				.filter((reached) => definitions.has(reached))
				.sort()
				.map((reached) => [
					reached,
					schemas[reached],
				]),
		)
		const variants = componentVariants.get(name) ?? []
		const known = variants.find((variant) => variant.closure === closure)

		if (known) {
			keys.set(name, known.key)
			continue
		}

		let key = name
		let suffix = 2

		while (componentIdOfKey.has(key)) {
			key = `${name}__v${suffix}`
			suffix += 1
		}

		componentIdOfKey.set(key, name)
		componentVariants.set(name, [
			...variants,
			{
				closure,
				key,
			},
		])
		keys.set(name, key)
	}

	return keys
}

/** What a document reaches before its component schemas: its paths and the rest. */
function documentRoots(document: OpenAPIObject): string[] {
	const { components, ...rest } = document
	const { schemas: _schemas, ...otherComponents } = components ?? {}

	return componentNamesIn([
		rest,
		otherComponents,
	])
}

type ShapesById = {
	/** Each id the document holds in more than one shape: the keys it reaches. */
	groups: Map<string, string[]>
	/** The keys of those ids that nothing in the document reaches. */
	unreached: Set<string>
}

/**
 * The ids a document holds in more than one shape, keeping per id only the
 * shapes the document reaches — from its paths, its other components and every
 * schema of a single shape. A shape nothing reaches is listed apart.
 */
function shapesByIdOf(document: OpenAPIObject): ShapesById {
	const schemas = document.components?.schemas ?? {}
	const keysById = new Map<string, string[]>()

	for (const key of Object.keys(schemas)) {
		const id = componentIdOf(key)

		keysById.set(id, [
			...(keysById.get(id) ?? []),
			key,
		])
	}

	const singles = [
		...keysById.values(),
	].flatMap((keys) => (keys.length === 1 ? keys : []))
	const reached = reachedComponents(
		[
			...documentRoots(document),
			...singles,
		],
		schemas,
	)
	const groups = new Map<string, string[]>()
	const unreached = new Set<string>()

	for (const [id, keys] of keysById) {
		if (keys.length === 1) {
			continue
		}

		for (const key of keys) {
			if (!reached.has(key)) {
				unreached.add(key)
			}
		}

		groups.set(
			id,
			keys.filter((key) => reached.has(key)),
		)
	}

	return {
		groups,
		unreached,
	}
}

/** The operations of a document that reach a component key: `GET /api/v1/…`. */
function operationsReaching(document: OpenAPIObject, key: string): string[] {
	const schemas = document.components?.schemas ?? {}
	const components = document.components as
		| ComponentsWithRequestBodies
		| undefined
	const found: string[] = []

	for (const [path, pathItem] of Object.entries(document.paths ?? {})) {
		for (const [method, operation] of Object.entries(pathItem ?? {})) {
			if (typeof operation !== 'object' || operation === null) {
				continue
			}

			const direct = componentNamesIn(operation)
			const moved = JSON.stringify(operation).matchAll(
				/"#\/components\/(requestBodies|responses)\/([^"]+)"/g,
			)

			for (const [, section, name] of moved) {
				const target =
					section === 'requestBodies'
						? components?.requestBodies?.[name as string]
						: components?.responses?.[name as string]

				direct.push(...componentNamesIn(target))
			}

			if (reachedComponents(direct, schemas).has(key)) {
				found.push(`${method.toUpperCase()} ${path}`)
			}
		}
	}

	return found
}

/** Renames component schema keys and every reference to them, in a document. */
function renameComponents(
	document: OpenAPIObject,
	renames: ReadonlyMap<string, string>,
	dropped: ReadonlySet<string>,
): OpenAPIObject {
	if (renames.size === 0 && dropped.size === 0) {
		return document
	}

	const renamed = renameComponentReferences(
		document,
		(name) => renames.get(name) ?? name,
	) as OpenAPIObject
	const schemas = renamed.components?.schemas ?? {}

	return {
		...renamed,
		components: {
			...renamed.components,
			schemas: Object.fromEntries(
				Object.entries(schemas)
					.filter(([key]) => !dropped.has(key))
					.map(([key, schema]) => [
						renames.get(key) ?? key,
						schema,
					]),
			),
		},
	}
}

/** Pooled keys of an id with one shape in the document, back to the id. */
function renameSingleShapes(
	document: OpenAPIObject,
	groups: ReadonlyMap<string, string[]>,
	renames: Map<string, string>,
): void {
	for (const key of Object.keys(document.components?.schemas ?? {})) {
		const id = componentIdOf(key)
		const isSingleShape = !groups.has(id)

		if (isSingleShape && key !== id) {
			renames.set(key, id)
		}
	}
}

/**
 * Publishes one document's component schemas under their ids: the shape of
 * `Product` the document reaches is `Product`, whichever key the process pool
 * holds it under (`Product__v2`). This is where the server refuses an id with
 * two shapes: two different `Product`s the same document reaches throw,
 * naming the operations that reach each one. A shape the document does not
 * reach is left out of it.
 *
 * {@link filterDocumentByPrefix} runs it on each project's document, and
 * `Server.create` on the one document of an app without projects, before it
 * listens.
 *
 * @param document - One document: an audience's, or the whole app's.
 * @param documentName - How the error names the document; defaults to its title.
 * @returns The document with every component under its id.
 * @throws when the document reaches two different schemas under one id.
 */
export function publishComponentNames(
	document: OpenAPIObject,
	documentName: string = document.info?.title ?? 'the document',
): OpenAPIObject {
	const { groups, unreached } = shapesByIdOf(document)
	const renames = new Map<string, string>()

	for (const [id, keys] of groups) {
		if (keys.length > 1) {
			const where = keys
				.map(
					(key, index) =>
						`shape ${index + 1}: ${operationsReaching(document, key).join(', ') || 'no operation'}`,
				)
				.join('; ')

			throw new Error(
				`[openapi] two different schemas publish the component '${id}' in ${documentName} — an id names one schema per document: reuse the schema that holds it, or give the other its own .meta({ id }) (${where})`,
			)
		}

		const [key] = keys

		if (key !== undefined && key !== id) {
			renames.set(key, id)
		}
	}

	renameSingleShapes(document, groups, renames)

	return renameComponents(document, renames, unreached)
}

/**
 * The combined document — every audience in one, the one `Server.create` hands
 * to Swagger at `/{globalPrefix}` when it has projects — where two audiences
 * may each publish their own `Product`. One document cannot hold both under
 * one name, so here, and only here, each shape of an id that has several is
 * named after the projects that reach it: `ConsoleProduct` and
 * `BackofficeProduct`, `ConsoleManagementProduct` for a shape two share. An id
 * with one shape keeps its name, and a shape nothing reaches is left out. Each
 * project's own document keeps the plain id ({@link filterDocumentByPrefix}).
 *
 * @param document - The whole app's document, before any project is cut.
 * @param projects - The projects, as `Server.create` receives them.
 * @param allPrefixes - Every project's prefix.
 * @returns The document with every shape under a name of its own.
 */
export function qualifyComponentNames(
	document: OpenAPIObject,
	projects: readonly ApiProject[],
	allPrefixes: string[],
): OpenAPIObject {
	const { groups, unreached } = shapesByIdOf(document)
	const renames = new Map<string, string>()
	const taken: Record<string, true> = Object.fromEntries(
		Object.keys(document.components?.schemas ?? {}).map((key) => [
			componentIdOf(key),
			true,
		]),
	)
	const reachedBy = projects.map((project) => ({
		keys: new Set(
			Object.keys(
				selectByPrefix(document, project, allPrefixes).components?.schemas ??
					{},
			),
		),
		qualifier: toPascalWords(project.prefix ?? project.name),
	}))

	for (const [id, keys] of groups) {
		const [only] = keys
		const hasOneShape = keys.length === 1

		if (hasOneShape && only !== id) {
			renames.set(only as string, id)
		}

		if (hasOneShape) {
			continue
		}

		for (const key of keys) {
			const qualifier = reachedBy
				.filter((project) => project.keys.has(key))
				.map((project) => project.qualifier)
				.join('')
			const name = uniqueComponentName(`${qualifier}${id}`, taken)

			taken[name] = true
			renames.set(key, name)
		}
	}

	renameSingleShapes(document, groups, renames)

	return renameComponents(document, renames, unreached)
}

function componentNameOf(reference: string): string | undefined {
	return reference.startsWith(COMPONENT_SCHEMA_PREFIX)
		? reference.slice(COMPONENT_SCHEMA_PREFIX.length)
		: undefined
}

/** The values a variant's discriminator property takes: `enum`, as cleaned. */
function discriminatorValues(
	variant: SchemaObject,
	propertyName: string,
): string[] {
	const property = schemaProperties(variant).properties[propertyName]
	const values = property?.enum ?? []

	return values.filter((value): value is string => typeof value === 'string')
}

function toPascalWords(value: string): string {
	return value
		.split(/[^a-zA-Z0-9]+/)
		.filter(Boolean)
		.map((word) => `${word[0]?.toUpperCase() ?? ''}${word.slice(1)}`)
		.join('')
}

/** Every schema nested directly in `schema`, written in place (no `$ref`). */
function subschemasOf(schema: SchemaObject): SchemaObject[] {
	const record = schema as Record<string, unknown>
	const nested: unknown[] = [
		...Object.values(schema.properties ?? {}),
		record.additionalProperties,
		record.items,
		record.not,
		...[
			'allOf',
			'anyOf',
			'oneOf',
			'prefixItems',
		].flatMap((key) => {
			const list = record[key]

			return Array.isArray(list) ? list : []
		}),
	]

	return nested.filter(
		(item): item is SchemaObject =>
			!!item && typeof item === 'object' && !('$ref' in item),
	)
}

/**
 * Writes the `mapping` of every discriminated union in `schema`, by variant
 * component. A variant written in place gets a component of its own,
 * `<Union><Value>` (`Pet` + `dog` → `PetDog`), when the union is itself a named
 * schema (`owner`).
 *
 * A union with no name and a nameless variant cannot map it: OpenAPI maps a
 * value to a component only. It stays a plain `oneOf`, as it was before unions
 * published a discriminator. Naming it (or its variants) gives it the map:
 * `PaginationMetaSchema` of `@turystack/query-dsl`, on every page envelope, is
 * `PaginationMeta`, with `PaginationMetaPage` and `PaginationMetaCursor`.
 */
function publishDiscriminators(
	schema: SchemaObject,
	owner: string | undefined,
	resolveComponent: (name: string) => SchemaObject | undefined,
	addComponent: (name: string, schema: SchemaObject) => void,
): void {
	const discriminator = schema.discriminator as
		| {
				mapping?: Record<string, string>
				propertyName: string
		  }
		| undefined
	const variants = schema.oneOf ?? []
	const hasNamelessVariant = variants.some((variant) => !('$ref' in variant))

	if (discriminator && hasNamelessVariant && !owner) {
		delete schema.discriminator
	} else if (discriminator) {
		const mapping: Record<string, string> = {}

		variants.forEach((variant, index) => {
			const reference = '$ref' in variant ? variant.$ref : undefined
			const referencedName =
				reference === undefined ? undefined : componentNameOf(reference)
			const target =
				referencedName === undefined
					? (variant as SchemaObject)
					: resolveComponent(referencedName)
			const values = target
				? discriminatorValues(target, discriminator.propertyName)
				: []

			if (values.length === 0) {
				throw new Error(
					`[openapi] the union discriminated by '${discriminator.propertyName}'${owner ? ` (${owner})` : ''}: variant ${index + 1} sets no literal '${discriminator.propertyName}', so the mapping cannot name it`,
				)
			}

			let name = referencedName

			if (name === undefined) {
				name = `${owner}${toPascalWords(values[0] as string)}`
				publishDiscriminators(
					variant as SchemaObject,
					undefined,
					resolveComponent,
					addComponent,
				)
				addComponent(name, variant as SchemaObject)
				variants[index] = {
					$ref: `${COMPONENT_SCHEMA_PREFIX}${name}`,
				}
			}

			for (const value of values) {
				mapping[value] = `${COMPONENT_SCHEMA_PREFIX}${name}`
			}
		})

		discriminator.mapping = mapping
	}

	for (const nested of subschemasOf(schema)) {
		publishDiscriminators(nested, undefined, resolveComponent, addComponent)
	}
}

/**
 * Converts a Zod schema to a cleaned JSON Schema (OpenAPI-compatible).
 *
 * A schema with `.meta({ id })` is published once, in `components`, and
 * referenced by `$ref` wherever it sits, the top level included: the id is the
 * name a generated client gives the type (`Role`, `RoleStatus`). Its input side
 * is `<id>Input` when it reads differently as a request ({@link sidesAgree}).
 * Nothing is named by shape: two enums with the same values stay two.
 *
 * A string's `pattern` is published, for the SDK generator to turn into the
 * client's `.regex()`, except where {@link publishPatterns} drops it: the
 * pattern Zod adds for `email`, `uuid`, `date-time` and the like, which only
 * repeats the `format`, and one whose flags (`i`, `m`, `s`, `v`, a `u` the
 * source needs) JSON Schema cannot carry, which would print a different rule.
 * A discriminated union publishes its `discriminator` with the `mapping`
 * ({@link publishDiscriminators}); an output object is left open ({@link
 * openOutputObject}). A `Date` is a `date-time` string where the server reads
 * or writes one as text ({@link publishDateAsWireString}).
 *
 * @param schema - Any Zod schema.
 * @param io - `'input'` for requests (shows raw input of transforms/pipes),
 *   `'output'` for responses. Defaults to `'output'`.
 * @param components - Where the named schemas go: one document's map, as the
 *   contract's document passes its own, where an id with a second shape is
 *   refused. Defaults to the process pool the server's documents are cut from,
 *   which keeps each shape of an id under its own key (`Product`,
 *   `Product__v2`) and leaves the check to each document
 *   ({@link publishComponentNames}).
 * @returns A cleaned {@link SchemaObject} suitable for Swagger.
 * @throws when two different schemas publish one name in `components` (or in
 *   the one conversion), or a variant of a discriminated union sets no literal
 *   discriminator.
 */
export function toJsonSchema(
	schema: z.ZodSchema,
	io: 'input' | 'output' = 'output',
	components: SchemaComponents = namedComponentSchemas,
): SchemaObject {
	const { jsonSchema, schemasById } = convert(schema, io)
	const definitions = jsonSchema.$defs ?? {}
	const nameOf = (id: string) => {
		const definitionSchema = schemasById.get(id)
		const isInputSide =
			io === 'input' && definitionSchema && !sidesAgree(definitionSchema)

		return isInputSide ? `${id}Input` : id
	}
	const names = new Map<string, string>()

	for (const key of Object.keys(definitions)) {
		const isGenerated = GENERATED_DEFINITION.test(key)

		if (!isGenerated) {
			names.set(key, nameOf(key))
		}
	}

	const rootId = idOf(schema)
	const rootName = rootId === undefined ? undefined : nameOf(rootId)
	const rewritten = rewriteReferences(jsonSchema, (reference) => {
		if (reference === '#' && rootName) {
			return `${COMPONENT_SCHEMA_PREFIX}${rootName}`
		}

		const key = getLocalDefinitionName(reference)
		const name = key === undefined ? undefined : names.get(key)

		return name === undefined ? reference : `${COMPONENT_SCHEMA_PREFIX}${name}`
	}) as SchemaObjectWithLocalDefinitions
	const { $defs: rewrittenDefinitions = {}, ...root } = rewritten
	const generated = Object.fromEntries(
		Object.entries(rewrittenDefinitions).filter(([key]) => !names.has(key)),
	)
	const withGenerated = (value: SchemaObject | ReferenceObject) =>
		cleanSchema({
			...value,
			$defs: generated,
		} as SchemaObjectWithLocalDefinitions)
	const local = new Map<string, SchemaObject>()

	for (const [key, name] of names) {
		local.set(name, withGenerated(rewrittenDefinitions[key] as SchemaObject))
	}

	const published = withGenerated(root as SchemaObject)

	// Zod up to 4.4 writes a named root in place; later versions point it at its
	// own `$defs` entry, which is already the component.
	const rootIsItsOwnReference =
		(published as ReferenceObject).$ref ===
			`${COMPONENT_SCHEMA_PREFIX}${rootName}` &&
		Object.keys(published).length === 1

	if (rootName && !rootIsItsOwnReference) {
		local.set(rootName, published)
	}

	const resolveComponent = (name: string) =>
		local.get(name) ?? components.get(name)
	const added = new Map<string, SchemaObject>()
	const addComponent = (name: string, variant: SchemaObject) => {
		publishComponent(added, name, variant)
	}

	for (const [name, definition] of local) {
		publishDiscriminators(definition, name, resolveComponent, addComponent)
	}

	if (!rootName) {
		publishDiscriminators(published, undefined, resolveComponent, addComponent)
	}

	const conversion: SchemaComponents = new Map()

	for (const [name, definition] of [
		...local,
		...added,
	]) {
		publishComponent(conversion, name, definition)
	}

	// The process pool holds every audience at once: each shape of an id goes
	// under its own key, and each document is checked when it is assembled.
	if (components === namedComponentSchemas) {
		const keys = poolKeysOf(conversion)
		const pooled = (name: string) => keys.get(name) ?? name

		for (const [name, definition] of conversion) {
			namedComponentSchemas.set(
				pooled(name),
				renameComponentReferences(definition, pooled) as SchemaObject,
			)
		}

		return rootName
			? ({
					$ref: `${COMPONENT_SCHEMA_PREFIX}${pooled(rootName)}`,
				} as SchemaObject)
			: (renameComponentReferences(published, pooled) as SchemaObject)
	}

	for (const [name, definition] of conversion) {
		publishComponent(components, name, definition)
	}

	return rootName
		? ({
				$ref: `${COMPONENT_SCHEMA_PREFIX}${rootName}`,
			} as SchemaObject)
		: published
}

/**
 * The schema a `$ref` of {@link toJsonSchema} names, or the schema itself: what
 * reads a schema's properties (a query's parameters) reads through the name.
 */
export function dereference(
	schema: SchemaObject,
	components: SchemaComponents = namedComponentSchemas,
): SchemaObject {
	const reference = (schema as ReferenceObject).$ref
	const name =
		typeof reference === 'string' ? componentNameOf(reference) : undefined
	const target = name === undefined ? undefined : components.get(name)

	return target ?? schema
}

type SchemaProperties = {
	properties: Record<string, SchemaObject>
	required: string[]
}

function schemaProperties(schema: SchemaObject): SchemaProperties {
	let properties = {
		...(schema.properties as Record<string, SchemaObject> | undefined),
	}
	let required = [
		...(schema.required ?? []),
	]

	for (const item of schema.allOf ?? []) {
		const nested = schemaProperties(item as SchemaObject)

		properties = {
			...properties,
			...nested.properties,
		}
		required = [
			...required,
			...nested.required,
		]
	}

	return {
		properties,
		required,
	}
}

/** One query-string parameter, as a client sends it. */
export type QueryParameter = {
	name: string
	required: boolean
	schema: SchemaObject
}

/**
 * The parameters a query schema documents, from its JSON Schema (`input` side).
 *
 * `allOf` is how an intersection arrives, so it is walked too. The one reader
 * of a query: `@Route` and the contract's document both list parameters from
 * here, or the two would disagree on what a route accepts.
 */
export function queryParametersOf(schema: SchemaObject): QueryParameter[] {
	const { properties, required } = schemaProperties(schema)

	return Object.entries(properties).map(([name, property]) => {
		const isListedRequired = required.includes(name)

		return {
			name,
			required: !('default' in property) && isListedRequired,
			schema: property,
		}
	})
}

/**
 * Filters an OpenAPI document to include only paths matching a project prefix.
 *
 * For projects with a prefix, includes paths starting with `/v1/{prefix}/`.
 * For the default project (no prefix), includes paths not claimed by any other prefix.
 * Also filters tags and component schemas to only those referenced by matching paths.
 *
 * The project's document is one document: its component schemas are published
 * under their ids ({@link publishComponentNames}), so the `Product` of this
 * audience is `Product` here even when another audience has its own.
 *
 * @throws when the project reaches two different schemas under one id.
 */
export function filterDocumentByPrefix(
	document: OpenAPIObject,
	project: ApiProject,
	allPrefixes: string[],
	extraSchemaNames: string[] = [],
): OpenAPIObject {
	return publishComponentNames(
		selectByPrefix(document, project, allPrefixes, extraSchemaNames),
		project.title,
	)
}

/** {@link filterDocumentByPrefix}, with the components under their pooled keys. */
function selectByPrefix(
	document: OpenAPIObject,
	project: ApiProject,
	allPrefixes: string[],
	extraSchemaNames: string[] = [],
): OpenAPIObject {
	const { prefix } = project

	const filteredPaths: OpenAPIObject['paths'] = {}
	const usedTags = new Set<string>()
	// A model whose id has several shapes in the process is kept through the
	// shape the project's routes reach, below; only one they do not reach is
	// added by its name.
	const hasShapes = (name: string) =>
		(componentVariants.get(name)?.length ?? 0) > 1
	const usedSchemaRefs = new Set<string>(
		extraSchemaNames.filter((name) => !hasShapes(name)),
	)
	const usedRequestBodyRefs = new Set<string>()
	const usedResponseRefs = new Set<string>()

	for (const [path, pathItem] of Object.entries(document.paths ?? {})) {
		const matches = prefix
			? path.includes(`/${prefix}/`)
			: allPrefixes.every((p) => !path.includes(`/${p}/`))

		if (!matches) {
			continue
		}

		filteredPaths[path] = pathItem

		for (const operation of Object.values(pathItem ?? {})) {
			if (typeof operation !== 'object' || operation === null) {
				continue
			}

			const op = operation as {
				tags?: string[]
			}
			for (const tag of op.tags ?? []) {
				usedTags.add(tag)
			}

			const json = JSON.stringify(pathItem)
			const refPattern = /"#\/components\/schemas\/([^"]+)"/g
			let match: RegExpExecArray | null

			while (true) {
				match = refPattern.exec(json)
				if (match === null) {
					break
				}
				usedSchemaRefs.add(match[1])
			}

			const requestBodyRefPattern = /"#\/components\/requestBodies\/([^"]+)"/g

			while (true) {
				match = requestBodyRefPattern.exec(json)
				if (match === null) {
					break
				}
				usedRequestBodyRefs.add(match[1])
			}

			const responseRefPattern = /"#\/components\/responses\/([^"]+)"/g

			while (true) {
				match = responseRefPattern.exec(json)
				if (match === null) {
					break
				}
				usedResponseRefs.add(match[1])
			}
		}
	}

	const allSchemas = document.components?.schemas ?? {}
	const components = document.components as
		| ComponentsWithRequestBodies
		| undefined
	const pending = [
		...usedSchemaRefs,
	]

	// A body or a response moved to `components` names its schemas there.
	for (const used of [
		...[
			...usedRequestBodyRefs,
		].map((name) => components?.requestBodies?.[name]),
		...[
			...usedResponseRefs,
		].map((name) => components?.responses?.[name]),
	]) {
		const json = JSON.stringify(used ?? {})

		for (const match of json.matchAll(/"#\/components\/schemas\/([^"]+)"/g)) {
			const reached = match[1] as string
			const alreadyUsed = usedSchemaRefs.has(reached)

			if (!alreadyUsed) {
				usedSchemaRefs.add(reached)
				pending.push(reached)
			}
		}
	}

	// A named schema refers to others (`Role` → `RoleKind`): keep what it reaches.
	const keepReached = () => {
		while (pending.length > 0) {
			const name = pending.pop() as string
			const json = JSON.stringify(allSchemas[name] ?? {})

			for (const match of json.matchAll(/"#\/components\/schemas\/([^"]+)"/g)) {
				const reached = match[1] as string
				const alreadyUsed = usedSchemaRefs.has(reached)

				if (!alreadyUsed) {
					usedSchemaRefs.add(reached)
					pending.push(reached)
				}
			}
		}
	}

	keepReached()

	for (const name of extraSchemaNames.filter(hasShapes)) {
		const isReached = [
			...usedSchemaRefs,
		].some((key) => componentIdOf(key) === name)

		if (!isReached) {
			usedSchemaRefs.add(name)
			pending.push(name)
		}
	}

	keepReached()

	const requestBodies = (
		document.components as ComponentsWithRequestBodies | undefined
	)?.requestBodies
	const responses = (
		document.components as ComponentsWithRequestBodies | undefined
	)?.responses

	return {
		...document,
		components: {
			...document.components,
			requestBodies: requestBodies
				? Object.fromEntries(
						Object.entries(requestBodies).filter(([name]) =>
							usedRequestBodyRefs.has(name),
						),
					)
				: undefined,
			responses: responses
				? Object.fromEntries(
						Object.entries(responses).filter(([name]) =>
							usedResponseRefs.has(name),
						),
					)
				: undefined,
			schemas: Object.fromEntries(
				Object.entries(document.components?.schemas ?? {}).filter(([name]) =>
					usedSchemaRefs.has(name),
				),
			),
		},
		info: {
			...document.info,
			title: project.title,
		},
		paths: filteredPaths,
		tags: (document.tags ?? []).filter((t) => usedTags.has(t.name)),
	}
}

/**
 * The OpenAPI version every document of this package declares. Its schemas are
 * JSON Schema 2020-12, what `z.toJSONSchema` writes by default: `null` among a
 * field's types, numeric exclusive bounds and `examples` lists are 3.1, and a
 * 3.0 validator refuses them. No `jsonSchemaDialect` is written: 3.1's default
 * dialect (`https://spec.openapis.org/oas/3.1/dialect/base`) is 2020-12 plus
 * the OpenAPI vocabulary (`discriminator`, `example`), which is what we emit.
 */
export const OPENAPI_VERSION = '3.1.0'

/**
 * Cleans and normalizes an OpenAPI document.
 *
 * Runs `nestjs-zod` cleanup and then applies {@link cleanSchema} to all component schemas.
 *
 * The named schemas are added under their keys in the process pool, every
 * audience's at once: an id two audiences give different shapes is there
 * twice (`Product`, `Product__v2`). The document is cut and named afterwards —
 * {@link filterDocumentByPrefix} per project, {@link publishComponentNames}
 * for an app without projects, {@link qualifyComponentNames} for the combined
 * one.
 */
export function createOpenApiDocument(document: OpenAPIObject): OpenAPIObject {
	const documentWithComponents = withRegisteredComponentSchemas({
		...document,
		openapi: OPENAPI_VERSION,
	})
	const cleaned = cleanupOpenApiDoc(
		applyComponentRefs(documentWithComponents),
		{
			version: '3.1',
		},
	)

	if (cleaned.components?.schemas) {
		cleaned.components.schemas = Object.fromEntries(
			Object.entries(cleaned.components.schemas).map(([name, schema]) => [
				name,
				cleanSchema(schema as SchemaObject),
			]),
		)
	}

	return applyResponseRefs(applyRequestBodyRefs(cleaned))
}
