import type { OpenAPIObject } from '@nestjs/swagger'
import { describe, expect, it } from 'vitest'

import {
	ERROR_SCHEMAS,
	EXCEPTION_SCHEMA,
	EXCEPTION_SCHEMA_NAME,
	forbiddenApiResponse,
	registerExceptionComponentSchema,
	unauthorizedApiResponse,
} from '@/openapi/openapi.errors.js'
import { createOpenApiDocument } from '@/openapi/openapi.utils.js'

describe('openapi errors', () => {
	describe('ERROR_SCHEMAS', () => {
		it('should describe the standard error body per status', () => {
			for (const status of [
				400,
				401,
				403,
				404,
				409,
				500,
			] as const) {
				const schema = ERROR_SCHEMAS[status]
				expect(schema.type).toBe('object')
				expect(schema.required).toEqual([
					'code',
					'message',
					'status_code',
				])
				expect(schema.properties.status_code).toEqual({
					enum: [
						status,
					],
					type: 'number',
				})
			}
		})

		it('should add the zod errors array to 400', () => {
			expect(ERROR_SCHEMAS[400].properties).toHaveProperty('errors')
		})

		it('should add resource identifiers to 404', () => {
			expect(ERROR_SCHEMAS[404].properties).toHaveProperty('resource_id')
			expect(ERROR_SCHEMAS[404].properties).toHaveProperty('resource_ids')
		})
	})

	describe('Exception component schema', () => {
		it('lands in components.schemas once registered', () => {
			registerExceptionComponentSchema()

			const document = createOpenApiDocument({
				info: {
					title: 'Test',
					version: '1.0',
				},
				openapi: '3.0.0',
				paths: {},
			} as OpenAPIObject)

			expect(
				document.components?.schemas?.[EXCEPTION_SCHEMA_NAME],
			).toBeDefined()
		})

		it('requires code, message and status_code; per-status fields optional', () => {
			expect(EXCEPTION_SCHEMA.required).toEqual([
				'code',
				'message',
				'status_code',
			])
			expect(Object.keys(EXCEPTION_SCHEMA.properties)).toEqual([
				'code',
				'errors',
				'message',
				'resource_id',
				'resource_ids',
				'status_code',
			])
		})
	})

	describe('codes cited in descriptions', () => {
		/** Every description string anywhere under a schema. */
		const descriptionsOf = (node: unknown): string[] => {
			if (!node || typeof node !== 'object') {
				return []
			}

			return Object.entries(node).flatMap(([key, value]) =>
				key === 'description' && typeof value === 'string'
					? [
							value,
						]
					: descriptionsOf(value),
			)
		}

		/** The code-like words a description quotes in parentheses. */
		const citedCodes = (text: string): string[] =>
			[
				...text.matchAll(/\(([A-Za-z][\w.]*)\)/g),
			].map(([, code]) => code as string)

		// A catalogue/issue code is snake_case, optionally dotted by domain; a
		// category code is SCREAMING_SNAKE.
		const CODE = /^(?:[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*|[A-Z][A-Z0-9_]*)$/

		it('rejects a camelCase code (negative control)', () => {
			expect(CODE.test('paginationIntegerInvalid')).toBe(false)
			expect(
				citedCodes("a custom issue's own (paginationIntegerInvalid)"),
			).toEqual([
				'paginationIntegerInvalid',
			])
		})

		it('cites no code: the response of its status lists them, the description stays terse', () => {
			const cited = [
				EXCEPTION_SCHEMA,
				...Object.values(ERROR_SCHEMAS),
			]
				.flatMap(descriptionsOf)
				.flatMap(citedCodes)

			expect(cited).toEqual([])
		})
	})

	describe('response decorators', () => {
		it('should build applicable ApiResponse decorators', () => {
			class Controller {
				handler() {}
			}

			const descriptor = Object.getOwnPropertyDescriptor(
				Controller.prototype,
				'handler',
			) as PropertyDescriptor

			expect(() =>
				unauthorizedApiResponse()(Controller.prototype, 'handler', descriptor),
			).not.toThrow()
			expect(() =>
				forbiddenApiResponse()(Controller.prototype, 'handler', descriptor),
			).not.toThrow()
		})
	})
})
