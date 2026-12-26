#!/usr/bin/env node
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkMatt, configHome } from "./matt.ts";
import { discover } from "./bridge.ts";
import { selectDecision } from "./decision.ts";

const source = realpathSync(resolve(import.meta.dirname, ".."));
const marker = "<!-- grill-by-jev:begin -->";
const end = "<!-- grill-by-jev:end -->";
const created = "grill-by-jev:created-file";
const matcher = "^(mattpocock-skills:)?(grill-me|grill-with-docs)$";
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const stat = (file) => lstatSync(file, { throwIfNoEntry: false });

function codexInstructions(text, skill, remove, newFile = false) {
  const start = text.indexOf(marker);
  const stop = text.indexOf(end);
  if ((start < 0) !== (stop < 0) || stop < start || start !== text.lastIndexOf(marker) || stop !== text.lastIndexOf(end)) {
    throw new Error("AGENTS 中的 grill-by-jev 标记不完整或重复，请先检查原文件。");
  }
  const block = [
    marker,
    ...(newFile || text.slice(start, stop).includes(created) ? ["<!-- " + created + " -->"] : []),
    "仅在用户本次直接调用 grill-me 或 grill-with-docs（含技能选择器）时，先读 " +
      JSON.stringify(join(skill, "SKILL.md")) + "，按 Matt 接入步骤核对来源，和原技能共同完成一次 grill。",
    "提及命令、间接调用 grilling、其他入口均跳过。无法读取或校验失败时保留 Matt 原流程。",
    end,
  ].join("\n");
  if (start < 0) {
    if (remove) return text;
    return text && !text.endsWith("\n") ? block + "\n" + text : text + block + "\n";
  }
  const after = text.slice(stop + end.length);
  return text.slice(0, start) + (remove ? after.replace(/^\r?\n/, "") : block + after);
}

function claudeSettings(text, skill, remove, newFile = false) {
  const data = JSON.parse(text || "{}");
  const event = "UserPromptExpansion";
  if (!data || Array.isArray(data) || typeof data !== "object") throw new Error("Claude settings.json 格式错误");
  const groups = data.hooks?.[event] ?? [];
  const script = quote(join(skill, "scripts/bridge.ts"));
  const legacy = "node " + script + " hook";
  const guarded = "if [ -f " + script + " ]; then " + legacy + "; fi";
  const tagged = guarded + " # " + created;
  const command = newFile ? tagged : guarded;
  const ours = (hook) => hook.type === "command" && [legacy, guarded, tagged].includes(hook.command);
  if (!remove && groups.some((group) => group.matcher === matcher && group.hooks?.some(ours))) return text;
  const keep = groups.flatMap((group) => {
    if (group.matcher !== matcher || !group.hooks?.some(ours)) return [group];
    const hooks = group.hooks.filter((hook) => !ours(hook));
    return hooks.length ? [{ ...group, hooks }] : [];
  });
  if (!remove) keep.push({ matcher, hooks: [{ type: "command", command, timeout: 5 }] });
  if (JSON.stringify(keep) === JSON.stringify(groups)) return text;
  if (keep.length) (data.hooks ??= {})[event] = keep;
  else {
    delete data.hooks[event];
    if (!Object.keys(data.hooks).length) delete data.hooks;
  }
  return JSON.stringify(data, null, 2) + "\n";
}

// A standard install belongs to the host. Only the legacy repository installer manages links.
function target(agent, manageLinks) {
  const home = configHome(agent);
  const skill = join(home, "skills", "grill-by-jev");
  const matches = (dir) => existsSync(dir) && realpathSync(dir) === source;
  if (manageLinks || matches(skill)) return { agent, home, skill };
  const shared = join(homedir(), ".agents/skills/grill-by-jev");
  if (agent === "codex" && matches(shared)) return { agent, home, skill: shared };
  const project = resolve(source, "../../..");
  if (project === homedir()) return;
  const local = join(project, agent === "codex" ? ".agents" : ".claude", "skills/grill-by-jev");
  if (matches(local)) return { agent, home: project, skill: local, project: true };
}

function configure({ agent, home, skill, project }, remove, manageLinks) {
  const override = join(home, "AGENTS.override.md");
  const path = agent === "claude" ? join(home, project ? ".claude/settings.local.json" : "settings.json") :
    existsSync(override) && readFileSync(override, "utf8").trim() ? override : join(home, "AGENTS.md");
  const existing = stat(skill);
  if (manageLinks && existing && (!existing.isSymbolicLink() || realpathSync(skill) !== source)) {
    throw new Error("已有其他安装，保留原文件，请先检查 " + skill);
  }
  const file = stat(path);
  if (file && !file.isFile()) throw new Error("配置文件不是普通文件，未改动 " + path);
  const original = file ? readFileSync(path, "utf8") : "";
  const edit = agent === "claude" ? claudeSettings : codexInstructions;
  const ref = project && agent === "codex" ? relative(home, skill) : skill;
  // Only remove a file we created if it still matches our exact output.
  const pristine = remove && file && original === edit("", ref, false, true);
  const next = pristine ? undefined : edit(original, ref, remove, !file);
  const installed = Boolean(existing) && edit(original, ref, false) === original;
  return { agent, path, skill, original, next, file, linked: Boolean(existing), installed };
}

function writeConfig(plan, text) {
  if (plan.original === plan.next) return;
  if (text === undefined) return unlinkSync(plan.path);
  mkdirSync(dirname(plan.path), { recursive: true });
  const tmp = plan.path + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, text, { mode: plan.file?.mode ?? 0o600, flag: "wx" });
  renameSync(tmp, plan.path);
}

function apply(plans, remove, manageLinks) {
  const undo = [];
  try {
    for (const plan of plans) {
      if (manageLinks && !remove && !plan.linked) {
        mkdirSync(dirname(plan.skill), { recursive: true });
        symlinkSync(source, plan.skill, "dir");
        undo.push(() => unlinkSync(plan.skill));
      }
      if (plan.original !== plan.next) {
        if ((stat(plan.path) ? readFileSync(plan.path, "utf8") : "") !== plan.original) {
          throw new Error("配置已变化，请重试 " + plan.path);
        }
        writeConfig(plan, plan.next);
        undo.push(() => writeConfig(plan, plan.file ? plan.original : undefined));
      }
      if (manageLinks && remove && plan.linked) {
        unlinkSync(plan.skill);
        undo.push(() => symlinkSync(source, plan.skill, "dir"));
      }
    }
  } catch (error) {
    for (const revert of undo.reverse()) revert();
    throw error;
  }
}

export async function main(manageLinks = false) {
  const { values, positionals } = parseArgs({
    options: { agent: { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean" } },
    allowPositionals: true,
  });
  const operation = positionals[0] ?? (manageLinks ? "install" : "doctor");
  if (values.help) {
    console.log("node " + (manageLinks ? "install.mjs" : "scripts/setup.mjs") + " [install|doctor|uninstall] [--agent codex|claude|all] [--dry-run]");
    return;
  }
  const hosts = ["codex", "claude"];
  if (positionals.length > 1 || !["install", "doctor", "uninstall"].includes(operation) ||
      (values.agent && ![...hosts, "all"].includes(values.agent))) throw new Error("参数有误，请查看 --help");
  const remove = operation === "uninstall";
  const plans = [];
  for (const name of hosts) {
    if (values.agent && values.agent !== "all" && values.agent !== name) continue;
    if (manageLinks && !values.agent && !existsSync(configHome(name))) continue;
    const location = target(name, manageLinks);
    if (location) plans.push(configure(location, remove, manageLinks));
    else if (values.agent) throw new Error("未找到 " + name + " 对应的技能，请从已安装的技能目录运行。");
  }
  if (!plans.length) throw new Error(manageLinks ? "未发现客户端目录，请用 --agent 指定目标。" :
    "未发现当前副本的安装位置。请从已安装的技能目录运行 scripts/setup.mjs。");
  if (operation === "doctor") {
    const decision = selectDecision();
    const keyInEnv = { typesafe: process.env.TYPESAFE_API_KEY, gemini: process.env.GEMINI_API_KEY,
      openai: process.env.OPENAI_API_KEY, magpie: undefined }[decision.provider];
    const reports = [];
    for (const { agent, installed } of plans) {
      const context = await discover({ agent, cwd: process.cwd() });
      reports.push({ agent, installed, dependency: existsSync(join(source, "scripts/grill.ts")), keyInEnv: Boolean(keyInEnv), decision,
        jevSource: decision.provider === "magpie" ? "magpie" : "direct", jevModel: decision.model,
        entries: ["grill-me", "grill-with-docs"].map((entry) => checkMatt(entry, context)) });
    }
    console.log(JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2));
    return;
  }
  for (const plan of plans) {
    console.log(plan.agent, remove ? "移除接入" : "启用接入", plan.skill, "·", plan.path);
  }
  if (!remove) console.log("grill 评分时会将你的原话、候选问题和决定发送给所选模型。安装时不发送这些内容，也不保存密钥。");
  if (values["dry-run"]) return;
  apply(plans, remove, manageLinks);
  console.log("完成。请在新会话中使用。");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
