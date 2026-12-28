import 'reflect-metadata'

import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger'
import { Test } from '@nestjs/testing'
import {
	DateRangeSchema,
	ListSchema,
	MoneyRangeSchema,
	PaginationSchema,
	QuerySchema,
	SearchSchema,
	SortSchema,
} from '@turystack/query-dsl'
import { describe, expect, it } from 'vitest'

import { Controller } from '@/decorators/controller.decorator.js'
import { Route } from '@/decorators/route.decorator.js'

/**
 * `QuerySchema` from query-dsl is a flat `z.object` piped into a transform
 * that nests the groups. The document must show the flat parameters — the ones a
 * client actually sends — not the nested output.
 */
describe('Route query from query-dsl', () => {
	const query = QuerySchema({
		amount: MoneyRangeSchema,
		created_at: DateRangeSchema,
		pagination: PaginationSchema({
			maxLimit: 50,
		}),
		search: SearchSchema({
			fields: [
				'number',
				'customer_email',
			],
		}),
		sort: SortSchema(
			[
				'created_at',
				'amount',
			],
			{
				default: [
					{
						direction: 'desc',
						field: 'created_at',
					},
				],
			},
		),
		status: ListSchema([
			'pending',
			'paid',
			'cancelled',
		]),
	})

	async function document() {
		@Controller({
			path: 'orders',
			tag: 'Orders',
		})
		class OrdersController {
			@Route({
				description: 'Lists orders.',
				method: 'GET',
				parameters: {
					query,
				},
				path: '',
				summary: 'List Orders',
			})
			async list() {}
		}

		const moduleRef = await Test.createTestingModule({
			controllers: [
				OrdersController,
			],
		}).compile()
		const app = moduleRef.createNestApplication()
		await app.init()

		const doc = SwaggerModule.createDocument(app, new DocumentBuilder().build())
		await app.close()

		return doc
	}

	it('documents each flat param as its own query parameter', async () => {
		const doc = await document()
		const operation = Object.values(doc.paths)[0]?.get
		const parameters = (operation?.parameters ?? []) as {
			in: string
			name: string
			required?: boolean
		}[]
		const inQuery = parameters.filter((parameter) => parameter.in === 'query')

		expect(
			inQuery
				.map((parameter) => parameter.name)
				.filter((name) => name !== 'fields')
				.sort(),
		).toEqual(
			[
				'status',
				'amount',
				'created_at',
				'sort',
				'page',
				'limit',
				'next_cursor',
				'previous_cursor',
				'search',
				'search_in',
			].sort(),
		)
		// Nothing a list endpoint reads is mandatory on the wire.
		expect(inQuery.filter((parameter) => parameter.required)).toEqual([])
		// The nested output keys never leak into the document.
		expect(inQuery.map((parameter) => parameter.name)).not.toContain(
			'pagination',
		)
	})
})
