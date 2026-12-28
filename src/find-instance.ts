import type { INestApplicationContext } from '@nestjs/common'
import { ModulesContainer } from '@nestjs/core'

/**
 * The resolved instance of `type`, looked up in the module graph rather than
 * with `app.get`: an app made by `NestFactory.create` is wrapped in a proxy
 * that answers a failed `get` — the module not registered — with
 * `process.exit(1)` (`abortOnError`), before any `catch` here could run.
 * Reading the container never throws for a missing provider.
 *
 * `undefined` when no module provides `type`.
 */
export function findInstance<T>(
	app: INestApplicationContext,
	type: abstract new (...constructorArguments: never[]) => T,
): T | undefined {
	for (const module of app.get(ModulesContainer).values()) {
		const instance = module.providers.get(type)?.instance

		if (instance instanceof type) {
			return instance
		}
	}

	return undefined
}
