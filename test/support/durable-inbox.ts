import {
  createEmptyDurableInboxState,
  type DurableInboxStateStore,
} from "../../src/ingest/durable-inbox/state-machine";

export function createInMemoryDurableInboxStore(): DurableInboxStateStore {
  const state = createEmptyDurableInboxState();
  return { transaction: (operation) => operation(state) };
}
