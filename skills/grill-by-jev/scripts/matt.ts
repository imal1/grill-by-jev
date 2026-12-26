/**
 * Resolve the skills the host actually exposes. Read-only: no network update,
 * no edits to Matt, no second registration of a native command.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export type Host = "claude" | "codex";
export type Entry = "grill-me" | "grill-with-docs" | "grill-by-jev";
export interface Skill {
  name: string;
  path: string;
  enabled?: boolean;
  pluginId?: string | null;
}
export interface Discovery {
  agent: Host;
  cwd: string;
  root?: string;
  skills?: Skill[];
  selected?: string;
  plugin?: string;
}

const names = ["grill-me", "grill-with-docs", "grilling", "domain-modeling"];
export const pluginName = "mattpocock-skills";

function skillsAt(root: string, pluginId?: string): Skill[] {
  const found: Skill[] = [];
  for (const name of names) {
    const bucket = name === "grilling" || name === "grill-me" ? "productivity" : "engineering";
    for (const folder of [root, join(root, bucket), join(root, "skills", bucket), join(root, "skills")]) {
      const path = join(folder, name, "SKILL.md");
      if (existsSync(path)) found.push({ name, path, pluginId });
    }
  }
  return found;
}

function readJson(path: string) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

export function configHome(agent: Host): string {
  const custom = agent === "codex" ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
  return resolve(custom || join(homedir(), "." + agent));
}

function projectDirs(cwd: string) {
  const dirs = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.push(dir);
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir || dir === homedir()) return dirs;
  }
}

// Use Claude's active installation record, never the newest directory in a cache.
function claudePlugin(home: string, dirs: string[]): Skill[] {
  const settings = [
    join(home, "settings.json"),
    ...[...dirs].reverse().flatMap((dir) =>
      ["settings.json", "settings.local.json"].map((f) => join(dir, ".claude", f))),
  ];
  const enabled = Object.assign(Object.create(null), ...settings.map((file) => readJson(file).enabledPlugins));
  const plugins = readJson(join(home, "plugins", "installed_plugins.json")).plugins ?? {};
  const result: Skill[] = [];
  for (const [id, records] of Object.entries(plugins)) {
    if (id.split("@")[0] !== pluginName || enabled[id] === false || !Array.isArray(records)) continue;
    for (const record of records) {
      if (record.projectPath && !dirs.includes(resolve(record.projectPath))) continue;
      if (typeof record.installPath !== "string") continue;
      const manifest = readJson(join(record.installPath, ".claude-plugin", "plugin.json"));
      if (manifest.name !== pluginName) continue;
      for (const skill of skillsAt(record.installPath, id)) {
        if (Array.isArray(manifest.skills) &&
            !manifest.skills.some((p: string) => resolve(record.installPath, p) === dirname(skill.path))) continue;
        result.push(skill);
      }
    }
  }
  return result;
}

function inventory(options: Discovery): Skill[] {
  if (options.root) return skillsAt(resolve(options.root));
  if (options.skills) return options.skills.filter((s) => s.enabled !== false && names.includes(s.name));
  const home = configHome(options.agent);
  const dirs = projectDirs(options.cwd);
  if (options.agent === "claude") {
    if (options.plugin) return claudePlugin(home, dirs);
    const personal = skillsAt(join(home, "skills"));
    const project = dirs.flatMap((d) => skillsAt(join(d, ".claude", "skills")));
    const local = [...personal, ...project.filter((s) => !personal.some((p) => s.name === p.name))];
    return options.plugin === "" ? local : [...local, ...claudePlugin(home, dirs)];
  }
  // Fallback for clients without an App Server. A supplied host inventory is authoritative.
  return [...dirs.map((d) => join(d, ".agents", "skills")), join(homedir(), ".agents", "skills"),
    join(home, "skills")].flatMap((root) => skillsAt(root));
}

function sourceFile(skill: Skill) {
  let path = realpathSync(skill.path);
  let text = readFileSync(path, "utf8");
  // Magpie exposes a tiny slash-command shim; its .skills link points at the updatable source.
  if (text.includes("The user called up the skill ")) {
    const target = /Its instructions are in its SKILL\.md at `([^`]+)`/.exec(text)?.[1];
    if (!target || basename(target) !== "SKILL.md" || basename(dirname(target)) !== skill.name ||
        basename(dirname(dirname(target))) !== ".skills") throw new Error("无法解析 Magpie 路由");
    path = realpathSync(target);
    text = readFileSync(path, "utf8");
  }
  const parsed = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!parsed || /^name:\s*["']?([\w-]+)["']?\s*$/m.exec(parsed[1]!)?.[1] !== skill.name) {
    throw new Error("技能名称和来源不匹配");
  }
  return { path, body: parsed[2]!.trim(), sha256: createHash("sha256").update(text).digest("hex") };
}

export function sameSkillFile(path: string, selected: string): boolean {
  if (path === selected) return true;
  try {
    return realpathSync(path) === realpathSync(selected);
  } catch {
    return false;
  }
}

// Check only the parts of the workflow we compose with. Presentation, examples,
// descriptions and additional domain vocabulary are owned by the installed Matt.
function supports(name: string, body: string): boolean {
  const text = body.replace(/[*_`]/g, "").replace(/\s+/g, " ");
  switch (name) {
    case "grill-me":
      return /call the skill tool/i.test(text) && /["']grilling["']/.test(text) && !/domain-modeling/.test(text);
    case "grill-with-docs":
      return /call the skill tool/i.test(text) && /["']grilling["']/.test(text) &&
        /["']domain-modeling["']/.test(text);
    case "grilling":
      return [/\brounds?\b/i, /\bfrontier\b/i, /recommended answer/i, /decisions.{0,25}user/i,
        /until (?:the )?user confirms/i].every((rule) => rule.test(text));
    case "domain-modeling":
      return /GLOSSARY\.md/i.test(text) && /\bADRs?\b/i.test(text);
    default:
      return false;
  }
}

export function checkMatt(entry: Entry, options: Discovery) {
  const required = entry === "grill-by-jev" ? ["grilling"] : [entry, "grilling"];
  if (entry === "grill-with-docs") required.push("domain-modeling");
  const files: Record<string, { path: string; sha256: string }> = {};
  const issues: string[] = [];
  try {
    const available = inventory(options);
    const entries = available.filter((s) => s.name === entry &&
      (!options.selected || sameSkillFile(s.path, options.selected)));
    if (options.selected && !entries.length) throw new Error("宿主选中的入口不可用");
    // A namespaced plugin must use its own dependencies, never another install's namesakes.
    const selection = options.plugin ?? (entries.length === 1 ? entries[0]!.pluginId ?? "" : undefined);
    if (selection && selection.split("@")[0] !== pluginName) throw new Error("所选插件并非 Matt Skills");
    for (const name of required) {
      try {
        let candidates = name === entry ? entries : available.filter((s) => s.name === name);
        if (selection !== undefined) {
          candidates = candidates.filter((s) => options.plugin ?
            s.pluginId?.split("@")[0] === selection : (s.pluginId ?? "") === selection);
        }
        const sources = new Map(candidates.map(sourceFile).map((s) => [s.path, s]));
        if (!sources.size) throw new Error("未安装或未启用");
        if (sources.size > 1) throw new Error("存在多个来源，需由宿主明确选择");
        const { path, body, sha256 } = [...sources.values()][0]!;
        files[name] = { path, sha256 };
        if (!supports(name, body)) throw new Error("未识别当前调用约定");
      } catch (error) {
        issues.push(name + " · " + (error as Error).message);
      }
    }
  } catch (error) {
    issues.push((error as Error).message);
  }
  const compatible = issues.length === 0;
  return { entry, compatible, files, issues,
    action: compatible ? "augment" : entry === "grill-by-jev" ? "standalone" : "native" };
}
