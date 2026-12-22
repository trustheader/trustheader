// Vitest global setup: a directory, removed after the run, where the first worker
// to need a migrated database leaves its image for the others.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    migratedDatabaseDirectory: string;
  }
}

export default function setup(project: TestProject): () => void {
  const directory = mkdtempSync(join(tmpdir(), "migrated-database-"));
  project.provide("migratedDatabaseDirectory", directory);
  return () => {
    rmSync(directory, { recursive: true, force: true });
  };
}
