import 'reflect-metadata'

import type { INestApplication } from '@nestjs/common'
import { Module } from '@nestjs/common'
import { compileErrors, validate } from '@readme/openapi-parser'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { Server } from '@/server.factory.js'

import { Controller } from '@/decorators/controller.decorator.js'
import { Route } from '@/decorators/route.decorator.js'

// biome-ignore lint/suspicious/noExplicitAny: documents are plain JSON, read by path.
type Loose = any

/** The same id, `Product`, with the shape each audience reads. */
const consoleProduct = z
	.object({
		name: z.string(),
		product_id: z.string(),
	})
	.meta({
		id: 'Product',
	})
const backofficeProduct = z
	.object({
		name: z.string(),
		organization_id: z.string(),
		product_id: z.string(),
	})
	.meta({
		id: 'Product',
	})

const productPath = z.object({
	product_id: z.string(),
})

@Controller({
	path: 'products',
	prefix: 'console',
	tag: 'Product',
})
class ConsoleProductController {
	@Route({
		description: 'Read',
		method: 'GET',
		parameters: {
			pathParameters: productPath,
		},
		path: ':product_id',
		responses: {
			200: consoleProduct,
		},
		summary: 'Read',
	})
	read() {
		return {}
	}
}

// The model it registers by name is its own Product, not the console's.
@Controller({
	path: 'products',
	prefix: 'backoffice',
	schemas: {
		Product: {
			schema: backofficeProduct,
		},
	},
	tag: 'Product',
})
class BackofficeProductController {
	@Route({
		description: 'List',
		method: 'GET',
		responses: {
			200: z.object({
				data: z.array(backofficeProduct),
			}),
		},
		summary: 'List',
	})
	list() {
		return {
			data: [],
		}
	}
}

/** A second `Product` in the console: one document, two shapes. */
@Controller({
	path: 'archived-products',
	prefix: 'console',
	tag: 'Product',
})
class ConsoleArchiveController {
	@Route({
		description: 'Read',
		method: 'GET',
		parameters: {
			pathParameters: productPath,
		},
		path: ':product_id',
		responses: {
			200: backofficeProduct,
		},
		summary: 'Read',
	})
	read() {
		return {}
	}
}

@Module({
	controllers: [
		ConsoleProductController,
		BackofficeProductController,
	],
})
class AudiencesModule {}

@Module({
	controllers: [
		ConsoleProductController,
		ConsoleArchiveController,
	],
})
class OneAudienceModule {}

const projects = [
	{
		name: 'console',
		prefix: 'console',
		title: 'Console API',
	},
	{
		name: 'backoffice',
		prefix: 'backoffice',
		title: 'Backoffice API',
	},
]

async function expectValid31(document: Loose) {
	const result = await validate(structuredClone(document) as never)

	expect(document.openapi).toBe('3.1.0')
	expect(result.valid ? '' : compileErrors(result)).toBe('')
}

describe('Server.create: a component id per document', () => {
	let app: INestApplication | undefined

	afterEach(async () => {
		await app?.close()
		app = undefined
	})

	it('serves each audience its own Product, and the combined document both, named apart', async () => {
		app = await Server.create(AudiencesModule, {
			description: 'd',
			port: 0,
			projects,
			title: 'Audiences',
		})

		const url = (await app.getUrl()).replace('[::1]', 'localhost')
		const read = async (path: string) =>
			(await (await fetch(`${url}${path}`)).json()) as Loose
		const consoleDocument = await read('/api/v1/console/openapi')
		const backofficeDocument = await read('/api/v1/backoffice/openapi')
		const combined = await read('/api-json')

		expect(
			Object.keys(consoleDocument.components.schemas.Product.properties),
		).toEqual([
			'name',
			'product_id',
		])
		expect(
			Object.keys(backofficeDocument.components.schemas.Product.properties),
		).toEqual([
			'name',
			'organization_id',
			'product_id',
		])

		for (const document of [
			consoleDocument,
			backofficeDocument,
		]) {
			expect(JSON.stringify(document)).not.toContain('__v')
			await expectValid31(document)
		}

		expect(combined.components.schemas).not.toHaveProperty('Product')
		expect(
			Object.keys(combined.components.schemas.ConsoleProduct.properties),
		).toEqual([
			'name',
			'product_id',
		])
		expect(
			Object.keys(combined.components.schemas.BackofficeProduct.properties),
		).toEqual([
			'name',
			'organization_id',
			'product_id',
		])
		expect(JSON.stringify(combined)).not.toContain('__v')
		await expectValid31(combined)
	})

	it('refuses to boot when one audience gives Product two shapes', async () => {
		await expect(
			Server.create(OneAudienceModule, {
				description: 'd',
				port: 0,
				projects,
				title: 'One audience',
			}),
		).rejects.toThrow(
			/two different schemas publish the component 'Product' in Console API — .*GET \/api\/v1\/console\/products\/\{product_id\}.*GET \/api\/v1\/console\/archived-products\/\{product_id\}/,
		)
	})

	it('refuses to boot an app without projects whose one document holds two shapes', async () => {
		await expect(
			Server.create(AudiencesModule, {
				description: 'd',
				port: 0,
				title: 'Single',
			}),
		).rejects.toThrow(
			/two different schemas publish the component 'Product' in Single/,
		)
	})
})
