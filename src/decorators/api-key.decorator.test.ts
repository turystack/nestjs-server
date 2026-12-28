import { Controller, Get, type INestApplication, Module } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
	API_KEY_HEADER,
	API_KEY_UNAUTHORIZED_CODE,
	ApiKeyAuth,
	apiKeyMatches,
} from '@/decorators/api-key.decorator.js'

const KEY = Symbol('KEY')

@ApiKeyAuth(KEY)
@Controller('guarded')
class GuardedController {
	@Get()
	read() {
		return {
			reached: true,
		}
	}
}

async function appWith(key: string): Promise<{
	app: INestApplication
	url: string
}> {
	@Module({
		controllers: [
			GuardedController,
		],
		providers: [
			{
				provide: KEY,
				useValue: key,
			},
		],
	})
	class GuardedModule {}

	const moduleRef = await Test.createTestingModule({
		imports: [
			GuardedModule,
		],
	}).compile()
	const app = moduleRef.createNestApplication()

	await app.listen(0)

	return {
		app,
		url: await app.getUrl(),
	}
}

describe('apiKeyMatches', () => {
	it.each([
		{
			expected: 'secret',
			matches: true,
			received: 'secret',
		},
		{
			expected: 'secret',
			matches: false,
			received: 'secreT',
		},
		{
			expected: 'secret',
			matches: false,
			received: 'secret-and-more',
		},
		{
			expected: 'secret',
			matches: false,
			received: undefined,
		},
		{
			expected: '',
			matches: false,
			received: '',
		},
	])(
		'answers $matches for $received against $expected',
		({ expected, matches, received }) => {
			expect(apiKeyMatches(expected, received)).toBe(matches)
		},
	)
})

describe('ApiKeyAuth', () => {
	let app: INestApplication
	let url: string

	beforeAll(async () => {
		;({ app, url } = await appWith('the-key'))
	})

	afterAll(async () => {
		await app.close()
	})

	it('lets the right key through', async () => {
		const response = await fetch(`${url}/guarded`, {
			headers: {
				[API_KEY_HEADER]: 'the-key',
			},
		})

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			reached: true,
		})
	})

	it.each([
		{
			case: 'no key',
			headers: {},
		},
		{
			case: 'a wrong key',
			headers: {
				[API_KEY_HEADER]: 'not-the-key',
			},
		},
	])('refuses $case with 401 and the stable code', async ({ headers }) => {
		const response = await fetch(`${url}/guarded`, {
			headers,
		})
		const body = (await response.json()) as {
			code: string
		}

		expect(response.status).toBe(401)
		expect(body.code).toBe(API_KEY_UNAUTHORIZED_CODE)
	})

	it('refuses every request when the key was never set', async () => {
		const closed = await appWith('')
		const response = await fetch(`${closed.url}/guarded`, {
			headers: {
				[API_KEY_HEADER]: '',
			},
		})

		expect(response.status).toBe(401)
		await closed.app.close()
	})
})
