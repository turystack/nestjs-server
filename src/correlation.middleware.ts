import type { NextFunction, Request, Response } from 'express'

// A cycle with access-log.middleware.ts, safe: each reads the other's
// export only inside a function, never while the module evaluates.
import { clientFieldsOf } from '@/access-log.middleware.js'
import { checkLocales, LOCALE_HEADER, resolveRequestLocale } from '@/locale.js'

/** Header carrying an inbound correlation id. */
export const CORRELATION_ID_HEADER = 'x-correlation-id'

/** Longest inbound correlation id honoured; a ULID is 26, a UUID 36. */
export const CORRELATION_ID_MAX_LENGTH = 128

/**
 * What an inbound id may be made of. It is echoed in a response header and
 * written to every log line, so markup, quotes, spaces and control characters
 * are refused outright.
 */
const CORRELATION_ID = /^[A-Za-z0-9._:-]+$/

/** The inbound id when it is safe to honour; `undefined` has one generated. */
export function acceptCorrelationId(value: unknown): string | undefined {
	if (typeof value !== 'string' || value.length > CORRELATION_ID_MAX_LENGTH) {
		return undefined
	}

	const isSafe = CORRELATION_ID.test(value)

	return isSafe ? value : undefined
}

type Middleware = (
	request: Request,
	response: Response,
	next: NextFunction,
) => void

/**
 * Opens the request context, so everything downstream — use-cases, published
 * events, logs — shares one correlation id without any of them being handed it.
 *
 * An inbound id is honoured, so a chain that started in another service or in
 * the browser keeps its identity; otherwise one is generated here, at the point
 * where the operation begins. An inbound id longer than
 * {@link CORRELATION_ID_MAX_LENGTH} or outside `[A-Za-z0-9._:-]` is replaced by
 * a generated one, never echoed. The trace id comes from `traceparent` or
 * `x-amzn-trace-id` when the caller sent one. The request's origin address
 * and `user-agent` go in too (`ipAddress`, `userAgent`, read as the access log
 * reads them), so what the operation publishes says where the person acted
 * from — the actor block of `@turystack/nestjs-events`.
 *
 * Returns `undefined` when `@turystack/nestjs-context` is not installed: the
 * package is an optional peer and the server works without it.
 */
export async function createCorrelationMiddleware(
	header: string = CORRELATION_ID_HEADER,
	options: {
		/**
		 * The app's content locales. With them, what the request names —
		 * `x-locale` as `locale`, the best `Accept-Language` match as
		 * `acceptedLocale` — is put in the context (`currentLocale()` ranks
		 * them around the person's locale), and an `x-locale` none of them
		 * matches is answered 400 `request.locale_unsupported`.
		 */
		locales?: readonly string[]
	} = {},
): Promise<Middleware | undefined> {
	const locales = options.locales && checkLocales(options.locales)

	try {
		const { getCurrentContext, runWithContext, traceIdFromHeaders } =
			await import('@turystack/nestjs-context')

		return (request, response, next) => {
			const inbound = request.headers[header]
			const inboundIsList = Array.isArray(inbound)
			const correlationId = acceptCorrelationId(
				inboundIsList ? inbound[0] : inbound,
			)
			const requested = locales
				? resolveRequestLocale(request.headers, locales)
				: {}
			const locale = 'locale' in requested ? requested.locale : undefined
			const accepted = 'accepted' in requested ? requested.accepted : undefined
			const client = clientFieldsOf(request)

			runWithContext(
				// `locale`, `ipAddress` and `userAgent` are part of the context type
				// of newer @turystack/nestjs-context; the cast keeps this building
				// against an older one.
				{
					correlationId,
					traceId: traceIdFromHeaders(request.headers),
					...(locale && {
						locale,
					}),
					...(accepted && {
						acceptedLocale: accepted,
					}),
					...(client.ip_address && {
						ipAddress: client.ip_address,
					}),
					...(client.user_agent && {
						userAgent: client.user_agent,
					}),
				} as Parameters<typeof runWithContext>[0],
				() => {
					const resolved = getCurrentContext()?.correlationId

					// Echoed back so the caller can correlate from the outside too.
					if (resolved) {
						response.setHeader(header, resolved)
					}

					if (locales) {
						// The same URL answers in another language per these headers.
						response.vary('Accept-Language')
						response.vary(LOCALE_HEADER)
					}

					if ('refused' in requested) {
						response.status(400).json({
							code: 'request.locale_unsupported',
							locales,
							message: `The ${LOCALE_HEADER} header names a language this API does not serve.`,
							status_code: 400,
						})

						return
					}

					next()
				},
			)
		}
	} catch {
		return undefined
	}
}
