import { MemoryStorageAdapter } from "../storage/MemoryStorageAdapter.js"

/**
 * In-memory adapter for tests and throwaway peers; nothing survives the process.
 *
 * @deprecated Use {@link MemoryStorageAdapter} from
 * `@automerge/automerge-repo-subduction` instead.
 */
export class DummySubductionStorageAdapter extends MemoryStorageAdapter {}
