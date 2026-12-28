import { getCurrentContext } from '@turystack/nestjs-context'
import type { NextFunction, Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'

import { createCorrelationMiddleware } from '@/correlation.middleware.js'
import {
	checkLocales,
	LOCALE_HEADER,
	matchLocale,
	normalizeLocale,
	parseAcceptLanguage,
	resolveRequestLocale,
} from '@/locale.js'

const LOCALES = [
	'pt-br',
	'en',
	'es',
	'fr',
	'de',
] as const

describe('normalizeLocale', () => {
	it.each([
		[
			'pt-BR',
			'pt-br',
		],
		[
			' pt_BR ',
			'pt-br',
		],
		[
			'EN',
			'en',
		],
	])('%s → %s', (tag, expected) => {
		expect(normalizeLocale(tag)).toBe(expected)
	})
})

describe('parseAcceptLanguage', () => {
	it('is empty without a header', () => {
		expect(parseAcceptLanguage(undefined)).toEqual([])
		expect(parseAcceptLanguage('')).toEqual([])
	})

	it('orders by weight, ties in header order, dropping q=0, * and bad weights', () => {
		expect(
			parseAcceptLanguage(
				'en;q=0.8, fr, *, de;q=0, es;q=abc, pt-BR;q=0.8, it;q=1;q=0.5',
			),
		).toEqual([
			'fr',
			'en',
			'pt-BR',
		])
	})
})

describe('matchLocale', () => {
	it('matches the same tag in any case or separator', () => {
		expect(matchLocale('PT_br', LOCALES)).toBe('pt-br')
	})

	it('drops subtags from the right', () => {
		expect(matchLocale('en-GB', LOCALES)).toBe('en')
	})

	it('takes another region of the same language', () => {
		expect(matchLocale('pt-PT', LOCALES)).toBe('pt-br')
		expect(matchLocale('pt', LOCALES)).toBe('pt-br')
	})

	it('matches nothing for another language or a malformed tag', () => {
		expect(matchLocale('ja', LOCALES)).toBeUndefined()
		expect(matchLocale('<script>', LOCALES)).toBeUndefined()
	})
})

describe('resolveRequestLocale', () => {
	it('reads x-locale normalized, and the Accept-Language match apart', () => {
		expect(
			resolveRequestLocale(
				{
					'accept-language': 'de',
					[LOCALE_HEADER]: 'pt-BR',
				},
				LOCALES,
			),
		).toEqual({
			accepted: 'de',
			locale: 'pt-br',
		})
	})

	it('reads the first of a repeated header', () => {
		expect(
			resolveRequestLocale(
				{
					[LOCALE_HEADER]: [
						'fr',
						'de',
					],
				},
				LOCALES,
			),
		).toEqual({
			locale: 'fr',
		})
	})

	it('refuses an x-locale no supported locale matches', () => {
		expect(
			resolveRequestLocale(
				{
					[LOCALE_HEADER]: 'ja',
				},
				LOCALES,
			),
		).toEqual({
			refused: 'ja',
		})
	})

	it('keeps the best Accept-Language match when x-locale is absent or blank', () => {
		expect(
			resolveRequestLocale(
				{
					'accept-language': 'ja, es-MX;q=0.9, en;q=0.8',
					[LOCALE_HEADER]: ' ',
				},
				LOCALES,
			),
		).toEqual({
			accepted: 'es',
		})
	})

	it('has no locale when nothing matches', () => {
		expect(
			resolveRequestLocale(
				{
					'accept-language': 'ja',
				},
				LOCALES,
			),
		).toEqual({})
	})
})

describe('checkLocales', () => {
	it('normalizes the configured locales', () => {
		expect(
			checkLocales([
				'pt-BR',
				'en',
			]),
		).toEqual([
			'pt-br',
			'en',
		])
	})

	it('refuses a malformed or repeated locale at boot', () => {
		expect(() =>
			checkLocales([
				'en',
				'english!',
			]),
		).toThrow('locales[1] is "english!"')
		expect(() =>
			checkLocales([
				'en',
				'EN',
			]),
		).toThrow('repeats a locale')
	})
})

function createResponse() {
	const response = {
		json: vi.fn(),
		setHeader: vi.fn(),
		status: vi.fn(),
		vary: vi.fn(),
	}

	response.status.mockReturnValue(response)

	return response
}

describe('createCorrelationMiddleware — locales', () => {
	it('puts the request locale in the context and varies the response by it', async () => {
		const middleware = await createCorrelationMiddleware(undefined, {
			locales: LOCALES,
		})
		const response = createResponse()
		let seen: unknown

		middleware?.(
			{
				headers: {
					[LOCALE_HEADER]: 'FR',
				},
			} as unknown as Request,
			response as unknown as Response,
			(() => {
				seen = (
					getCurrentContext() as {
						locale?: string
					}
				)?.locale
			}) as NextFunction,
		)

		expect(seen).toBe('fr')
		expect(response.vary).toHaveBeenCalledWith('Accept-Language')

		let accepted: unknown

		middleware?.(
			{
				headers: {
					'accept-language': 'de-AT',
				},
			} as unknown as Request,
			response as unknown as Response,
			(() => {
				accepted = getCurrentContext()
			}) as NextFunction,
		)

		expect(accepted).toMatchObject({
			acceptedLocale: 'de',
		})
		expect(accepted).not.toHaveProperty('locale')
		expect(response.vary).toHaveBeenCalledWith(LOCALE_HEADER)
	})

	it('answers 400 to an x-locale the app does not serve, without reaching the route', async () => {
		const middleware = await createCorrelationMiddleware(undefined, {
			locales: LOCALES,
		})
		const response = createResponse()
		const next = vi.fn()

		middleware?.(
			{
				headers: {
					[LOCALE_HEADER]: 'ja',
				},
			} as unknown as Request,
			response as unknown as Response,
			next as NextFunction,
		)

		expect(next).not.toHaveBeenCalled()
		expect(response.status).toHaveBeenCalledWith(400)
		expect(response.json).toHaveBeenCalledWith({
			code: 'request.locale_unsupported',
			locales: [
				...LOCALES,
			],
			message: 'The x-locale header names a language this API does not serve.',
			status_code: 400,
		})
	})

	it('reads no locale when the app configured none', async () => {
		const middleware = await createCorrelationMiddleware()
		const response = createResponse()
		let seen: unknown = 'unset'

		middleware?.(
			{
				headers: {
					[LOCALE_HEADER]: 'fr',
				},
			} as unknown as Request,
			response as unknown as Response,
			(() => {
				seen = (
					getCurrentContext() as {
						locale?: string
					}
				)?.locale
			}) as NextFunction,
		)

		expect(seen).toBeUndefined()
		expect(response.vary).not.toHaveBeenCalled()
	})

	it('refuses malformed configured locales when the middleware is built', async () => {
		await expect(
			createCorrelationMiddleware(undefined, {
				locales: [
					'not a locale',
				],
			}),
		).rejects.toThrow('not a locale tag')
	})
})
