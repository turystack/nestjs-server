import { getCurrentContext } from '@turystack/nestjs-context'
import type { NextFunction, Request, Response } from 'express'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
	CORRELATION_ID_HEADER,
	CORRELATION_ID_MAX_LENGTH,
	createCorrelationMiddleware,
} from '@/correlation.middleware.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function createRequest(headers: Record<string, unknown> = {}): Request {
	return {
		headers,
	} as unknown as Request
}

function createResponse() {
	const headers = new Map<string, string>()

	return {
		headers,
		setHeader: vi.fn((name: string, value: string) => {
			headers.set(name, value)
		}),
	} as unknown as Response & {
		headers: Map<string, string>
		setHeader: ReturnType<typeof vi.fn>
	}
}

describe('createCorrelationMiddleware', () => {
	let middleware: NonNullable<
		Awaited<ReturnType<typeof createCorrelationMiddleware>>
	>

	beforeEach(async () => {
		const resolved = await createCorrelationMiddleware()

		if (!resolved) {
			throw new Error('context package should be installed in this workspace')
		}

		middleware = resolved
	})

	it('opens a scope so downstream code sees a correlation id', () => {
		let seen: string | undefined

		middleware(createRequest(), createResponse(), (() => {
			seen = getCurrentContext()?.correlationId
		}) as NextFunction)

		expect(seen).toMatch(/[0-9a-f-]{36}/)
	})

	it('puts the origin address and the user agent in the context, for the actor block of what the operation publishes', () => {
		let seen: Record<string, unknown> | undefined
		const request = {
			headers: {
				'user-agent': `Mozilla/5.0 ${'x'.repeat(600)}`,
			},
			ip: '189.40.12.80',
		} as unknown as Request

		middleware(request, createResponse(), (() => {
			seen = getCurrentContext() as unknown as Record<string, unknown>
		}) as NextFunction)

		expect(seen?.ipAddress).toBe('189.40.12.80')
		expect(seen?.userAgent).toHaveLength(512)
	})

	it('leaves both out when the request has neither', () => {
		let seen: Record<string, unknown> | undefined

		middleware(createRequest(), createResponse(), (() => {
			seen = getCurrentContext() as unknown as Record<string, unknown>
		}) as NextFunction)

		expect(seen).not.toHaveProperty('ipAddress')
		expect(seen).not.toHaveProperty('userAgent')
	})

	it('honours an inbound id so a chain started upstream keeps its identity', () => {
		let seen: string | undefined

		middleware(
			createRequest({
				[CORRELATION_ID_HEADER]: 'from-the-caller',
			}),
			createResponse(),
			(() => {
				seen = getCurrentContext()?.correlationId
			}) as NextFunction,
		)

		expect(seen).toBe('from-the-caller')
	})

	it.each([
		'01J9Z3K8QW-req.1:a_b',
		'a'.repeat(CORRELATION_ID_MAX_LENGTH),
	])('honours a well-formed inbound id: %s', (inbound) => {
		const response = createResponse()
		let seen: string | undefined

		middleware(
			createRequest({
				[CORRELATION_ID_HEADER]: inbound,
			}),
			response,
			(() => {
				seen = getCurrentContext()?.correlationId
			}) as NextFunction,
		)

		expect(seen).toBe(inbound)
		expect(response.headers.get(CORRELATION_ID_HEADER)).toBe(inbound)
	})

	it.each([
		[
			'markup',
			'<script>alert(1)</script>',
		],
		[
			'a quote',
			'abc"def',
		],
		[
			'a space',
			'abc def',
		],
		[
			'a CRLF',
			'abc\r\nSet-Cookie: x=1',
		],
		[
			'too long',
			'a'.repeat(CORRELATION_ID_MAX_LENGTH + 1),
		],
		[
			'empty',
			'',
		],
	])('replaces an inbound id with %s by a generated one', (_case, inbound) => {
		const response = createResponse()
		let seen: string | undefined

		middleware(
			createRequest({
				[CORRELATION_ID_HEADER]: inbound,
			}),
			response,
			(() => {
				seen = getCurrentContext()?.correlationId
			}) as NextFunction,
		)

		expect(seen).toMatch(UUID)
		expect(response.headers.get(CORRELATION_ID_HEADER)).toBe(seen)
	})

	it('takes the first value when the header arrives repeated', () => {
		let seen: string | undefined

		middleware(
			createRequest({
				[CORRELATION_ID_HEADER]: [
					'first',
					'second',
				],
			}),
			createResponse(),
			(() => {
				seen = getCurrentContext()?.correlationId
			}) as NextFunction,
		)

		expect(seen).toBe('first')
	})

	it('echoes the id back so the caller can correlate from outside', () => {
		const response = createResponse()

		middleware(
			createRequest({
				[CORRELATION_ID_HEADER]: 'req-1',
			}),
			response,
			(() => undefined) as NextFunction,
		)

		expect(response.setHeader).toHaveBeenCalledWith(
			CORRELATION_ID_HEADER,
			'req-1',
		)
	})

	it('echoes the generated id when the caller sent none', () => {
		const response = createResponse()

		middleware(createRequest(), response, (() => undefined) as NextFunction)

		expect(response.headers.get(CORRELATION_ID_HEADER)).toMatch(/[0-9a-f-]{36}/)
	})

	it('carries the trace id of an inbound traceparent', () => {
		let seen: string | undefined

		middleware(
			createRequest({
				traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
			}),
			createResponse(),
			(() => {
				seen = getCurrentContext()?.traceId
			}) as NextFunction,
		)

		expect(seen).toBe('4bf92f3577b34da6a3ce929d0e0e4736')
	})

	it('falls back to the X-Ray header for the trace id', () => {
		let seen: string | undefined

		middleware(
			createRequest({
				'x-amzn-trace-id': 'Root=1-5759e988-bd862e3fe1be46a994272793;Sampled=1',
			}),
			createResponse(),
			(() => {
				seen = getCurrentContext()?.traceId
			}) as NextFunction,
		)

		expect(seen).toBe('1-5759e988-bd862e3fe1be46a994272793')
	})

	it('closes the scope once the request is done', () => {
		middleware(
			createRequest(),
			createResponse(),
			(() => undefined) as NextFunction,
		)

		expect(getCurrentContext()).toBeUndefined()
	})

	it('keeps concurrent requests isolated', async () => {
		const seen: string[] = []

		await Promise.all([
			new Promise<void>((resolve) => {
				middleware(
					createRequest({
						[CORRELATION_ID_HEADER]: 'a',
					}),
					createResponse(),
					(async () => {
						await new Promise((tick) => setTimeout(tick, 10))
						seen.push(getCurrentContext()?.correlationId ?? 'lost')
						resolve()
					}) as NextFunction,
				)
			}),
			new Promise<void>((resolve) => {
				middleware(
					createRequest({
						[CORRELATION_ID_HEADER]: 'b',
					}),
					createResponse(),
					(() => {
						seen.push(getCurrentContext()?.correlationId ?? 'lost')
						resolve()
					}) as NextFunction,
				)
			}),
		])

		expect(seen.sort()).toEqual([
			'a',
			'b',
		])
	})
})
