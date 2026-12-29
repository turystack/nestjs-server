import { ApiResponse } from '@nestjs/swagger'

import { registerComponentSchema } from '@/openapi/openapi.utils.js'

const createErrorSchema = (
	status: number,
	extraProperties?: Record<string, unknown>,
) => ({
	properties: {
		code: {
			type: 'string',
		},
		message: {
			type: 'string',
		},
		status_code: {
			enum: [
				status,
			],
			type: 'number',
		},
		...extraProperties,
	},
	required: [
		'code',
		'message',
		'status_code',
	],
	type: 'object',
})

export const EXCEPTION_SCHEMA_NAME = 'Exception'

/** The `description` of an error response, by status. */
export const ERROR_DESCRIPTIONS: Record<number, string> = {
	400: 'Bad Request Error',
	401: 'Unauthorized Error',
	403: 'Forbidden Error',
	404: 'Not Found Error',
	409: 'Conflict Error',
	410: 'Gone Error',
	422: 'Unprocessable Entity Error',
	429: 'Too Many Requests Error',
	500: 'Internal Server Error',
}

/** `$ref` used by every error response — the SDK generates one named type. */
export const EXCEPTION_SCHEMA_REF = {
	$ref: `#/components/schemas/${EXCEPTION_SCHEMA_NAME}`,
}

/**
 * The single named error model of the API: the body every error response
 * carries (`AppErrorTransform` shape). `code` is always present — a catalogue
 * code (`order.already_paid`), `validation.invalid_payload`, or a category
 * code (`NOT_FOUND`). Status-specific fields are optional — `errors[]` on
 * validation (400), `resource_id`/`resource_ids` on not-found (404).
 */
export const EXCEPTION_SCHEMA = {
	properties: {
		code: {
			description: 'Stable error code',
			type: 'string',
		},
		errors: {
			description: 'Field validation issues (400)',
			items: {
				properties: {
					code: {
						description: 'Stable issue code',
						type: 'string',
					},
					message: {
						type: 'string',
					},
					path: {
						type: 'string',
					},
				},
				required: [
					'code',
					'message',
					'path',
				],
				type: 'object',
			},
			type: 'array',
		},
		message: {
			type: 'string',
		},
		resource_id: {
			description: 'Id not found (single lookup)',
			type: 'string',
		},
		resource_ids: {
			description: 'Ids not found (batch lookup)',
			items: {
				type: 'string',
			},
			type: 'array',
		},
		status_code: {
			description: 'HTTP status',
			type: 'number',
		},
	},
	required: [
		'code',
		'message',
		'status_code',
	],
	type: 'object',
} as const

/**
 * Registers the `Exception` model as a named OpenAPI component. Called by
 * `Server.create` before the document is built, so every error `$ref`
 * resolves and the SDK generator emits a single `Exception` type.
 */
export function registerExceptionComponentSchema(): void {
	registerComponentSchema(
		EXCEPTION_SCHEMA_NAME,
		EXCEPTION_SCHEMA as unknown as Parameters<
			typeof registerComponentSchema
		>[1],
	)
}

/** The code a pending step refuses every other route with (`RequiredActionError` of `@turystack/exceptions`). */
export const REQUIRED_ACTION_CODE = 'access.required_action'

/** The named model of a 429: `Exception` plus when to try again. */
export const RETRY_AFTER_EXCEPTION_SCHEMA_NAME = 'RetryAfterException'

/**
 * The body of every 429 (`ERR-L2`): `retryAfter()` of `@turystack/exceptions`
 * puts `retry_after` (whole seconds) and `retry_at` (the same instant, ISO
 * 8601) in it, and `AppErrorTransform` writes `Retry-After` from it — so the
 * generated client reads the wait from a type, not from a guess.
 */
export const RETRY_AFTER_EXCEPTION_SCHEMA = {
	allOf: [
		EXCEPTION_SCHEMA_REF,
		{
			properties: {
				retry_after: {
					description: 'Whole seconds to wait before trying again.',
					minimum: 0,
					type: 'integer',
				},
				retry_at: {
					description: 'The instant it may be tried again (ISO 8601).',
					format: 'date-time',
					type: 'string',
				},
			},
			required: [
				'retry_after',
				'retry_at',
			],
			type: 'object',
		},
	],
	description: 'A refusal that can be retried later, and when.',
} as const

/** The named model of `403 access.required_action`. */
export const REQUIRED_ACTION_EXCEPTION_SCHEMA_NAME = 'RequiredActionException'

/**
 * The body of `403 access.required_action` (`CTL-18`): `Exception` plus the
 * pending steps, in the shape the profile read carries — `requiredActions` is
 * that list as a JSON Schema (a `$ref` to the project's named list), or a
 * generic list of `{ kind }` when the contract names none.
 */
export function requiredActionExceptionSchema(
	requiredActions: Record<string, unknown> = {
		items: {
			properties: {
				kind: {
					type: 'string',
				},
			},
			required: [
				'kind',
			],
			type: 'object',
		},
		minItems: 1,
		type: 'array',
	},
): Record<string, unknown> {
	return {
		allOf: [
			EXCEPTION_SCHEMA_REF,
			{
				properties: {
					code: {
						enum: [
							REQUIRED_ACTION_CODE,
						],
						type: 'string',
					},
					required_actions: requiredActions,
				},
				required: [
					'code',
					'required_actions',
				],
				type: 'object',
			},
		],
		description: 'Pending steps that block the route',
	}
}

export const ERROR_SCHEMAS = {
	400: createErrorSchema(400, {
		errors: {
			items: {
				properties: {
					code: {
						type: 'string',
					},
					message: {
						type: 'string',
					},
					path: {
						type: 'string',
					},
				},
				required: [
					'code',
					'message',
					'path',
				],
				type: 'object',
			},
			type: 'array',
		},
	}),
	401: createErrorSchema(401),
	403: createErrorSchema(403),
	404: createErrorSchema(404, {
		resource_id: {
			description: 'Id not found (single lookup)',
			type: 'string',
		},
		resource_ids: {
			description: 'Ids not found (batch lookup)',
			items: {
				type: 'string',
			},
			type: 'array',
		},
	}),
	409: createErrorSchema(409),
	500: createErrorSchema(500),
} as const

export const unauthorizedApiResponse = () =>
	ApiResponse({
		content: {
			'application/json': {
				example: {
					code: 'access.unauthorized',
					message: 'Unauthorized.',
					status_code: 401,
				},
				schema: EXCEPTION_SCHEMA_REF,
			},
		},
		description: 'Unauthorized',
		status: 401,
	})

export const forbiddenApiResponse = () =>
	ApiResponse({
		content: {
			'application/json': {
				example: {
					code: 'access.forbidden',
					message: 'You are not authorized to perform this action.',
					status_code: 403,
				},
				schema: EXCEPTION_SCHEMA_REF,
			},
		},
		description: 'Forbidden',
		status: 403,
	})

/** The refusals of the access guards (`@turystack/nestjs-access`), as they answer them. */
const UNAUTHORIZED = {
	code: 'access.unauthorized',
	message: 'Unauthorized.',
	statusCode: 401,
} as const
const FORBIDDEN = {
	code: 'access.forbidden',
	message: 'You are not authorized to perform this action.',
	statusCode: 403,
} as const

/** What the access guards answer on a route, by who may call it. */
export const ACCESS_REFUSALS = {
	permission: [
		UNAUTHORIZED,
		FORBIDDEN,
	],
	public: [],
	session: [
		UNAUTHORIZED,
	],
} as const

/**
 * Where an operation says who may call it: `public`, `session` or
 * `permission` — or `optional`, a route one of the last two guards that a
 * visitor enters too (`@OptionalAuth()`).
 */
export const ACCESS_EXTENSION = 'x-access'

/** `x-access` of a route that also opens to a visitor. */
export const OPTIONAL_ACCESS = 'optional'

/**
 * Where an operation a pending step may refuse says so: `any` kind, or the
 * kinds it runs under (every other one refuses it).
 */
export const REQUIRED_ACTIONS_EXTENSION = 'x-required-actions'

/** The name `DocumentBuilder.addBearerAuth` gives the scheme. */
export const BEARER_SCHEME_NAME = 'bearer'

export const BEARER_SCHEME = {
	bearerFormat: 'JWT',
	scheme: 'bearer',
	type: 'http',
} as const

/** `security` of an operation a visitor enters too: no credential, or the session's. */
export const OPTIONAL_BEARER_SECURITY = [
	{},
	{
		bearer: [],
	},
]

/** `security` of an operation that requires a session. */
export const BEARER_SECURITY = [
	{
		[BEARER_SCHEME_NAME]: [],
	},
]
