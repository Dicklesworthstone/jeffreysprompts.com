import { z } from "zod";

export const PERSONAL_PROMPT_LINK_EVENT = "jfp:personal-prompt-link";
const PREFIX = "#personal=";
const identifier = z.string().uuid();

/** A device-local record identity, never the authored ID or prepared content. */
export function personalPromptHref(id: string): string {
  return `/contribute${PREFIX}${encodeURIComponent(identifier.parse(id))}`;
}

export function readPersonalPromptLink(hash: string): string | null {
  if (!hash.startsWith(PREFIX) && hash !== "#personal") return null;
  try {
    if (hash.length > 160 || !hash.startsWith(PREFIX)) throw new Error();
    return identifier.parse(decodeURIComponent(hash.slice(PREFIX.length)));
  } catch {
    throw new Error("This personal prompt link is invalid. Choose a saved prompt from My prompts.");
  }
}
