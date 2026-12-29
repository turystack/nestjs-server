export type { RouteAccess } from '@/route.access.js'

export {
	defineContract,
	defineRoute,
	failure,
	isFailure,
	scenariosOf,
	verifyContract,
} from '@/contract/contract.define.js'
export { diffContract } from '@/contract/contract.diff.js'
export {
	audiencesOf,
	contractDocument,
	operationKeyOf,
} from '@/contract/contract.document.js'
export type {
	ActionImpactNotices,
	ActionImpactOptions,
	ClosedActionImpact,
} from '@/contract/contract.impact.js'
export { defineActionImpact } from '@/contract/contract.impact.js'
export { CONTRACT_KINDS, exampleOf } from '@/contract/contract.mocks.js'
export {
	scenarioTags,
	uncoveredScenarios,
} from '@/contract/contract.scenarios.js'
export { serveContract } from '@/contract/contract.server.js'
export type {
	Contract,
	ContractAudienceAccess,
	ContractCan,
	ContractDesign,
	ContractDesignOperation,
	ContractDesignPage,
	ContractDocument,
	ContractDocumentExtension,
	ContractDrift,
	ContractFailure,
	ContractImpact,
	ContractKind,
	ContractMethod,
	ContractMock,
	ContractMockInput,
	ContractRemoves,
	ContractRoute,
	ContractRouteInput,
	ContractSession,
	ContractStatus,
	ContractUnreachable,
	MockContext,
	ServeContractOptions,
} from '@/contract/contract.types.js'
