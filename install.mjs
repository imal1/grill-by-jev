#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkMatt, configHome } from "./.claude/skills/grill-by-jev/scripts/matt.ts";
import { discover } from "./.claude/skills/grill-by-jev/scripts/bridge.ts";
import { selectDecision } from "./.claude/skills/grill-by-jev/scripts/decision.ts";

const source = realpathSync(join(import.meta.dirname, ".claude/skills/grill-by-jev"));
const marker = "<!-- grill-by-jev:begin -->";
const end = "<!-- grill-by-jev:end -->";
const matcher = "^(mattpocock-skills:)?(grill-me|grill-with-docs)$";
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const stat = (file) => lstatSync(file, { throwIfNoEntry: false });

function codexInstructions(text, skill, remove) {
  const start = text.indexOf(marker);
  const stop = text.indexOf(end);
  if ((start < 0) !== (stop < 0) || stop < start || start !== text.lastIndexOf(marker) || stop !== text.lastIndexOf(end)) {
    throw new Error("AGENTS 中的 grill-by-jev 标记不完整或重复，请先检查原文件。");
  }
  const block = [
    marker,
    "仅在用户本次直接调用 grill-me 或 grill-with-docs（含技能选择器）时，先读 " +
      JSON.stringify(join(skill, "SKILL.md")) + "，按 Matt 接入步骤核对来源，和原技能共同执行一次访谈。",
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

function claudeSettings(text, skill, remove) {
  const data = JSON.parse(text || "{}");
  const event = "UserPromptExpansion";
  if (!data || Array.isArray(data) || typeof data !== "object") throw new Error("Claude settings.json 格式错误");
  const groups = data.hooks?.[event] ?? [];
  const command = "node " + quote(join(skill, "scripts/bridge.ts")) + " hook";
  const ours = (hook) => hook.type === "command" && hook.command === command;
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

function configure(agent, remove) {
  const home = configHome(agent);
  const skill = join(home, "skills", "grill-by-jev");
  const override = join(home, "AGENTS.override.md");
  const path = agent === "claude" ? join(home, "settings.json") :
    existsSync(override) && readFileSync(override, "utf8").trim() ? override : join(home, "AGENTS.md");
  const existing = stat(skill);
  if (existing && (!existing.isSymbolicLink() || realpathSync(skill) !== source)) {
    throw new Error("已有其他安装，保留原文件，请先检查 " + skill);
  }
  const file = stat(path);
  if (file && !file.isFile()) throw new Error("配置文件不是普通文件，未改动 " + path);
  const original = file ? readFileSync(path, "utf8") : "";
  const edit = agent === "claude" ? claudeSettings : codexInstructions;
  const next = edit(original, skill, remove);
  const installed = Boolean(existing) && edit(original, skill, false) === original;
  return { agent, path, skill, original, next, file, linked: Boolean(existing), installed };
}

function writeConfig(plan, text) {
  if (plan.original === plan.next) return;
  if (text === undefined) return unlinkSync(plan.path);
  const tmp = plan.path + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, text, { mode: plan.file?.mode ?? 0o600, flag: "wx" });
  renameSync(tmp, plan.path);
}

function apply(plans, remove) {
  const undo = [];
  try {
    for (const plan of plans) {
      if (!remove && !plan.linked) {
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
      if (remove && plan.linked) {
        unlinkSync(plan.skill);
        undo.push(() => symlinkSync(source, plan.skill, "dir"));
      }
    }
  } catch (error) {
    for (const revert of undo.reverse()) revert();
    throw error;
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { agent: { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean" } },
    allowPositionals: true,
  });
  const operation = positionals[0] ?? "install";
  if (values.help) {
    console.log("node install.mjs [install|doctor|uninstall] [--agent codex|claude|all] [--dry-run]");
    return;
  }
  const hosts = ["codex", "claude"];
  if (positionals.length > 1 || !["install", "doctor", "uninstall"].includes(operation) ||
      (values.agent && ![...hosts, "all"].includes(values.agent))) throw new Error("参数有误，请查看 --help");
  const agents = hosts.filter((name) => values.agent ?
    values.agent === "all" || values.agent === name : existsSync(configHome(name)));
  if (!agents.length) throw new Error("未发现客户端目录。用 --agent codex 或 --agent claude 指定安装目标。");
  const remove = operation === "uninstall";
  const plans = agents.map((agent) => configure(agent, remove));
  const pkg = "@brainwires/jevwire";
  const lib = join(source, "node_modules", pkg);
  const expected = JSON.parse(readFileSync(join(source, "package.json"))).dependencies[pkg];
  const ready = existsSync(join(lib, "dist/lib.js")) && existsSync(join(lib, "package.json")) &&
    JSON.parse(readFileSync(join(lib, "package.json"))).version === expected;
  if (operation === "doctor") {
    const decision = selectDecision();
    const keyInEnv = { typesafe: process.env.TYPESAFE_API_KEY, gemini: process.env.GEMINI_API_KEY,
      openai: process.env.OPENAI_API_KEY, magpie: undefined }[decision.provider];
    for (const { agent, installed } of plans) {
      const context = await discover({ agent, cwd: process.cwd() });
      console.log(JSON.stringify({ agent, installed, dependency: ready, keyInEnv: Boolean(keyInEnv), decision,
        jevSource: decision.provider === "magpie" ? "magpie" : "direct", jevModel: decision.model,
        entries: ["grill-me", "grill-with-docs"].map((entry) => checkMatt(entry, context)) }, null, 2));
    }
    return;
  }
  for (const plan of plans) {
    console.log(plan.agent, remove ? "卸载" : "安装", plan.skill, "·", plan.path);
  }
  if (!remove) console.log("启用后，访谈原话和决定将发送给选定的决策模型。安装时不发送访谈，也不保存密钥。");
  if (values["dry-run"]) return;
  if (!ready && !remove) {
    const result = spawnSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"],
      { cwd: source, stdio: "inherit" });
    if (result.status !== 0) throw new Error("未能安装 JEV 依赖，未修改客户端。");
  }
  apply(plans, remove);
  console.log("完成。请在新会话中使用。");
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
