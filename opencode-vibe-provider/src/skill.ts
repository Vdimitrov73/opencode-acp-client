/**
 * Bundled host-tools skill (Wave 2, v0.4.0).
 *
 * The skill lives in the package at `skills/vibe-agent-host-tools/SKILL.md`
 * and is registered in-process on OpenCode's skill registry during plugin
 * activation. Nothing is written to the user's skill folders. When the host
 * skill registry API is absent (or registration fails), activation continues
 * and one `skill.disabled` notice is logged instead.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HOST_TOOLS_SKILL_ID = "vibe-agent-host-tools";
export const HOST_TOOLS_SKILL_PATH = fileURLToPath(
  new URL("../skills/vibe-agent-host-tools/SKILL.md", import.meta.url),
);

export interface BundledSkillInfo {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly path: string;
  readonly content: string;
}

export interface SkillRegistration {
  dispose(): Promise<void>;
}

interface HostSkillEditor {
  add?(skill: BundledSkillInfo): void;
}

interface HostSkillDomain {
  transform(callback: (editor: HostSkillEditor) => void): Promise<unknown> | unknown;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function frontmatterField(block: string, key: string): string | undefined {
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith(`${key}:`)) continue;
    const value = unquote(line.slice(key.length + 1));
    if (value.length > 0) return value;
  }
  return undefined;
}

/** Reads and parses the bundled SKILL.md into the host registry shape. */
export function readBundledHostToolsSkill(
  path: string = HOST_TOOLS_SKILL_PATH,
): BundledSkillInfo {
  const file = resolve(path);
  const raw = readFileSync(file, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  const frontmatter = match?.[1] ?? "";
  const content = match === null ? raw : raw.slice(match[0].length);
  const name = frontmatterField(frontmatter, "name") ?? HOST_TOOLS_SKILL_ID;
  const description = frontmatterField(frontmatter, "description");
  return {
    id: HOST_TOOLS_SKILL_ID,
    name,
    ...(description === undefined ? {} : { description }),
    path: file,
    content,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Registers the bundled skill through `ctx.skill.transform` when the host
 * exposes it. Never throws: an absent registry or a failed registration is
 * reported once as `skill.disabled` and activation continues.
 */
export async function registerBundledHostToolsSkill(
  ctx: { readonly skill?: unknown },
  warn: (message: string) => void,
): Promise<SkillRegistration | undefined> {
  const domain = ctx.skill as Partial<HostSkillDomain> | undefined;
  if (
    typeof domain !== "object" ||
    domain === null ||
    typeof domain.transform !== "function"
  ) {
    warn(
      "skill.disabled: host skill registry API is unavailable; bundled vibe-agent-host-tools skill was not registered",
    );
    return undefined;
  }
  let registration: unknown;
  try {
    const skill = readBundledHostToolsSkill();
    registration = await domain.transform.call(domain, (editor) => {
      if (typeof editor.add !== "function") {
        throw new Error("host skill editor has no add() method");
      }
      editor.add(skill);
    });
  } catch (error) {
    warn(
      `skill.disabled: bundled vibe-agent-host-tools skill could not be registered (${errorText(error)}); continuing without it`,
    );
    return undefined;
  }
  if (
    typeof registration !== "object" ||
    registration === null ||
    typeof (registration as { dispose?: unknown }).dispose !== "function"
  ) {
    return undefined;
  }
  const target = registration as { dispose(): Promise<void> | void };
  let disposed = false;
  return {
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      await target.dispose();
    },
  };
}
