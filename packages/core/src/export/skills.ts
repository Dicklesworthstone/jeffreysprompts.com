/**
 * SKILL.md exports and Node-only manifest hashing for installed skills.
 * Browser callers import ./skill-document to avoid pulling in Node crypto.
 */

import { createHash } from "crypto";
import type { Prompt } from "../prompts/types";
import { generateSkillMd } from "./skill-document";

export {
  generateSkillMd,
  generateWorkflowSkillMd,
  generateInstallScript,
  generateInstallOneLiner,
  generateSkillEntries,
  getUniqueDelimiter,
} from "./skill-document";

/** Manifest entry for a single installed skill or bundle. */
export interface SkillManifestEntry {
  id: string;
  kind: "prompt" | "bundle";
  version: string;
  hash: string;
  updatedAt: string;
}

/** Skills manifest for tracking installed JFP skills. */
export interface SkillManifest {
  entries: SkillManifestEntry[];
}

/** Compute SHA256 hash of content for manifest tracking. */
export function computeSkillHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Create a manifest entry for a prompt. */
export function createManifestEntry(prompt: Prompt): SkillManifestEntry {
  return {
    id: prompt.id,
    kind: "prompt",
    version: prompt.version,
    updatedAt: prompt.updatedAt ?? prompt.created,
    hash: computeSkillHash(generateSkillMd(prompt)),
  };
}
