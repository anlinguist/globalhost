// Role definitions for Managed Agents (ADR-0011): one versioned agent per role, synced by name.
// Prompts live in ../prompts/*.md so they read as prose and diff cleanly.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export type RoleId = "planner" | "builder" | "assessor" | "reviewer";
export const ROLE_IDS: readonly RoleId[] = ["planner", "builder", "assessor", "reviewer"];
/**
 * Roles that work on an issue (`globalhost run`, the dispatcher). The assessor works on a whole repo and the
 * reviewer on a pull request.
 */
export const ISSUE_ROLE_IDS: readonly RoleId[] = ["planner", "builder"];

export const DEFAULT_MODEL = "claude-opus-5-5";

/** The reviewer's verdict file in /mnt/session/outputs/: one JSON object matching core's ReviewOutputSchema. */
export const REVIEW_OUTPUT_FILE = "review-output.json";

export interface ToolConfig {
  name: string;
  enabled: boolean;
}

/** An uploaded custom skill, pinned to one version so a run's instructions are reproducible. */
export interface SkillPin {
  skillId: string;
  version: string;
}

export interface RoleDefinition {
  id: RoleId;
  /** Agent name in the Console workspace; also the sync key. */
  agentName: string;
  model: string;
  system: string;
  /** Overrides on top of the toolset default (all tools on, always_allow: the sandbox is the boundary). */
  toolConfigs: ToolConfig[];
  /** Files the role must leave in /mnt/session/outputs/. */
  requiredOutputs: string[];
  /** Profile skills (skills/<name>) the agent can load on demand. */
  skills: SkillPin[];
}

function prompt(name: string): string {
  // ../prompts resolves the same from src/ (tests) and dist/ (built package).
  return readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), "utf8").trim();
}

// No role gets web tools in Phase 1: egress is package registries only (ARCHITECTURE §4 rule 4).
const NO_WEB: ToolConfig[] = [
  { name: "web_fetch", enabled: false },
  { name: "web_search", enabled: false },
];

export function roleDefinition(id: RoleId, model: string = DEFAULT_MODEL, skills: readonly SkillPin[] = []): RoleDefinition {
  const system = `${prompt("common")}\n\n${prompt(id)}`;
  switch (id) {
    case "planner":
      return {
        id,
        agentName: "globalhost-planner",
        model,
        system,
        // The planner writes only its outputs; it has no reason to edit files in place.
        toolConfigs: [...NO_WEB, { name: "edit", enabled: false }],
        requiredOutputs: ["plan.md", "report.json"],
        skills: [...skills],
      };
    case "builder":
      return {
        id,
        agentName: "globalhost-builder",
        model,
        system,
        toolConfigs: NO_WEB,
        requiredOutputs: ["result.bundle", "report.json"],
        skills: [...skills],
      };
    case "assessor":
      return {
        id,
        agentName: "globalhost-assessor",
        model,
        system,
        // Read-only like the planner: it may build and test in its sandbox, but it never edits or bundles.
        toolConfigs: [...NO_WEB, { name: "edit", enabled: false }],
        requiredOutputs: ["assessment.md", "report.json"],
        skills: [...skills],
      };
    case "reviewer":
      return {
        id,
        agentName: "globalhost-reviewer",
        model,
        system,
        // Judges, never changes (ADR-0015): it may install, build, test and temporarily revert files in its
        // sandbox checkout, but it has no edit tool and hands back no bundle. Same egress as every role.
        toolConfigs: [...NO_WEB, { name: "edit", enabled: false }],
        requiredOutputs: [REVIEW_OUTPUT_FILE, "report.json"],
        skills: [...skills],
      };
  }
}

/**
 * G.Host's chat agent (ADR-0024 §6). Not a RoleId: it is no issue/repo/PR role, has no sandbox toolset (no bash, files,
 * web) and writes no outputs. Its only tools are custom tools the backend (packages/ghost) executes and lists itself;
 * the session holds no credentials.
 */
export interface GhostRoleDefinition {
  id: "ghost";
  agentName: string;
  model: string;
  /** The role prompt, then the skill's files inlined (no Managed Agents skill: those need the read tool). */
  system: string;
}

export const GHOST_AGENT_NAME = "globalhost-ghost";

/** One text file of the role's skill (skills/ghost), `path` relative to the skills/ directory. */
export interface SkillFile {
  path: string;
  text: string;
}

/**
 * The skill is inlined into the system prompt rather than attached: a Managed Agents skill requires the agent toolset's
 * read tool, and G.Host has custom tools only (ADR-0024 §6). Files go in path order so the prompt (and the agent's
 * definition hash) depends only on their content.
 */
export function ghostRoleDefinition(model: string = DEFAULT_MODEL, skill: readonly SkillFile[] = []): GhostRoleDefinition {
  const files = [...skill].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const inlined = files.map((f) => `<skill_file path="${f.path}">\n${f.text.trimEnd()}\n</skill_file>`).join("\n\n");
  const system = files.length === 0 ? prompt("ghost") : `${prompt("ghost")}\n\n# Skill: ghost\n\nThe factory's vocabulary and the owner's usual flows. Owner-authored and versioned with this prompt.\n\n${inlined}\n`;
  return { id: "ghost", agentName: GHOST_AGENT_NAME, model, system };
}

/** Stable hash of everything that defines the agent; a change means a new agent version. */
export function definitionHash(def: RoleDefinition): string {
  const material = JSON.stringify({ model: def.model, system: def.system, tools: def.toolConfigs, skills: def.skills });
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}
