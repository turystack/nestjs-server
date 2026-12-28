import type { OpenAPIObject } from '@nestjs/swagger'

/*
 * `OpenAPIObject` is the only document type every version of `@nestjs/swagger`
 * exports from its entry: its files are closed to imports since 11.3.
 */
type Components = NonNullable<OpenAPIObject['components']>

type Named<Key extends keyof Components> = NonNullable<Components[Key]>[string]

type Reference = {
	$ref: string
}

export type OperationObject = NonNullable<OpenAPIObject['paths'][string]['get']>

export type ReferenceObject = Extract<Named<'schemas'>, Reference>

export type RequestBodyObject = Exclude<Named<'requestBodies'>, Reference>

export type ResponseObject = Exclude<Named<'responses'>, Reference>

export type SchemaObject = Exclude<Named<'schemas'>, Reference>
