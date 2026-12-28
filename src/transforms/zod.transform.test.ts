import { BadRequestException } from '@nestjs/common'
import {
	DateRangeSchema,
	MoneyRangeSchema,
	PagePaginationSchema,
	QuerySchema,
	RangeSchema,
	SortSchema,
	TimezoneSchema,
} from '@turystack/query-dsl'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import {
	createZodValidationException,
	issueMessage,
} from '@/transforms/zod.transform.js'

/** The shape of every code `errors[].code` carries. */
const SNAKE_CASE = /^[a-z][a-z0-9_]*$/

describe('createZodValidationException', () => {
	it('should create a BadRequestException', () => {
		const exception = createZodValidationException({
			issues: [
				{
					code: 'invalid_type',
					message: 'Invalid type',
					path: [
						'name',
					],
				},
			],
		})

		expect(exception).toBeInstanceOf(BadRequestException)
	})

	it('should include formatted errors', () => {
		const schema = z.object({
			name: z.string(),
		})
		const result = schema.safeParse({
			name: 123,
		})

		if (result.success) {
			throw new Error('Expected failure')
		}

		const exception = createZodValidationException(result.error)
		const response = exception.getResponse() as Record<string, unknown>

		expect(response.status_code).toBe(400)
		expect(response).not.toHaveProperty('statusCode')
		expect(response.code).toBe('validation.invalid_payload')
		expect(response.message).toBe('Invalid payload')
		expect(Array.isArray(response.errors)).toBe(true)
	})

	it('should join nested paths with dot', () => {
		const schema = z.object({
			address: z.object({
				city: z.string(),
			}),
		})
		const result = schema.safeParse({
			address: {
				city: 42,
			},
		})

		if (result.success) {
			throw new Error('Expected failure')
		}

		const exception = createZodValidationException(result.error)
		const response = exception.getResponse() as Record<string, unknown>
		const errors = response.errors as Array<{
			path: string
		}>

		expect(errors[0].path).toBe('address.city')
	})

	it('should include error code and message per issue', () => {
		const schema = z.object({
			email: z.string().email(),
		})
		const result = schema.safeParse({
			email: 'bad',
		})

		if (result.success) {
			throw new Error('Expected failure')
		}

		const exception = createZodValidationException(result.error)
		const response = exception.getResponse() as Record<string, unknown>
		const errors = response.errors as Array<{
			code: string
			message: string
			path: string
		}>

		expect(errors[0].code).toBeDefined()
		expect(errors[0].message).toBeDefined()
		expect(errors[0].path).toBe('email')
	})

	it('should handle multiple validation errors', () => {
		const schema = z.object({
			age: z.number(),
			name: z.string(),
		})
		const result = schema.safeParse({
			age: 'bad',
			name: 123,
		})

		if (result.success) {
			throw new Error('Expected failure')
		}

		const exception = createZodValidationException(result.error)
		const response = exception.getResponse() as Record<string, unknown>
		const errors = response.errors as Array<unknown>

		expect(errors.length).toBeGreaterThanOrEqual(2)
	})

	it('carries the stable params.code of a custom issue, with a message', () => {
		const exception = createZodValidationException({
			issues: [
				{
					code: 'custom',
					input: 'x',
					message: '',
					params: {
						code: 'sort_invalid_field',
						field: 'secret',
					},
					path: [
						'sort',
					],
				},
			],
		})
		const response = exception.getResponse() as Record<string, unknown>

		expect(response.errors).toEqual([
			{
				code: 'sort_invalid_field',
				message: 'Sort invalid field',
				path: 'sort',
			},
		])
	})

	it('reads the code query-dsl sets on a real schema', () => {
		const schema = PagePaginationSchema()
		const result = schema.safeParse({
			limit: 'abc',
		})

		if (result.success) {
			throw new Error('Expected failure')
		}

		const exception = createZodValidationException(result.error)
		const errors = (exception.getResponse() as Record<string, unknown>)
			.errors as Array<{
			code: string
			message: string
		}>

		expect(errors.length).toBeGreaterThan(0)
		expect(errors[0]?.code).toBe('pagination_integer_invalid')
		expect(errors[0]?.message).toBe('Pagination integer invalid')
	})

	it('answers a real list query with snake_case codes and readable messages', () => {
		const schema = QuerySchema({
			amount: MoneyRangeSchema,
			created_at: DateRangeSchema,
			pagination: PagePaginationSchema(),
			quantity: RangeSchema,
			sort: SortSchema([
				'created_at',
			]),
			tz: TimezoneSchema,
		})
		const result = schema.safeParse({
			amount: '>500;<300',
			created_at: '>=2026-02-30',
			limit: 'abc',
			quantity: '>=1;>=2',
			sort: '-secret',
			tz: 'Mars/Olympus',
		})

		if (result.success) {
			throw new Error('Expected failure')
		}

		const body = createZodValidationException(result.error).getResponse() as {
			errors: Array<{
				code: string
				message: string
				path: string
			}>
		}

		expect(body.errors.map((error) => error.code).sort()).toEqual([
			'date_invalid',
			'money_range_empty',
			'pagination_integer_invalid',
			'range_duplicated_operator',
			'sort_invalid_field',
			'timezone_invalid',
		])
		for (const error of body.errors) {
			expect(error.code).toMatch(SNAKE_CASE)
			expect(error.message).toMatch(/^[A-Z][a-z0-9 ]+$/)
		}
		expect(
			body.errors.find((error) => error.code === 'money_range_empty')?.message,
		).toBe('Money range empty')
	})

	it('flags a camelCase code as not snake_case (negative control)', () => {
		expect('paginationIntegerInvalid').not.toMatch(SNAKE_CASE)
		expect(issueMessage('paginationIntegerInvalid')).toBe(
			'Paginationintegerinvalid',
		)
	})

	it('keeps a custom issue without params.code as custom, never with an empty message', () => {
		const schema = z.string().refine(() => false, {
			message: '',
		})
		const result = schema.safeParse('x')

		if (result.success) {
			throw new Error('Expected failure')
		}

		const errors = (
			createZodValidationException(result.error).getResponse() as Record<
				string,
				unknown
			>
		).errors as Array<{
			code: string
			message: string
		}>

		expect(errors[0]).toEqual({
			code: 'custom',
			message: 'Invalid value',
			path: '',
		})
	})

	it('reads the code, not the generic text Zod fills a coded issue with', () => {
		const exception = createZodValidationException({
			issues: [
				{
					code: 'custom',
					message: 'Invalid input',
					params: {
						code: 'sort_invalid_field',
					},
					path: [
						'sort',
					],
				},
			],
		})

		expect((exception.getResponse() as Record<string, unknown>).errors).toEqual(
			[
				{
					code: 'sort_invalid_field',
					message: 'Sort invalid field',
					path: 'sort',
				},
			],
		)
	})

	it("keeps Zod's message on an issue without params.code", () => {
		const exception = createZodValidationException({
			issues: [
				{
					code: 'too_small',
					message: 'Too small: expected string to have >=3 characters',
					path: [
						'name',
					],
				},
			],
		})

		expect((exception.getResponse() as Record<string, unknown>).errors).toEqual(
			[
				{
					code: 'too_small',
					message: 'Too small: expected string to have >=3 characters',
					path: 'name',
				},
			],
		)
	})

	it.each([
		[
			'pagination_integer_invalid',
			'Pagination integer invalid',
		],
		[
			'database.cursor_expired',
			'Cursor expired',
		],
		[
			'custom',
			'Invalid value',
		],
		[
			'',
			'Invalid value',
		],
	])('reads %s as %s', (code, message) => {
		expect(issueMessage(code)).toBe(message)
	})
})
