import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { checkMatt, pluginName, sameSkillFile, type Discovery, type Entry, type Skill } from "./matt.ts";

const skillPath = fileURLToPath(new URL("../SKILL.md", import.meta.url));
const commands = ["grill-me", "grill-with-docs"] as const;

// Request an inventory only. Never create a thread, start a turn or send the user's prompt.
export function codexSkills(cwd: string): Promise<Skill[] | undefined> {
  return new Promise((resolveList, reject) => {
    const child = spawn("codex", ["app-server", "--listen", "stdio://"], {
      cwd, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(new Error("Codex 技能查询超时")), 6000);
    let done = false;
    function finish(error?: Error, skills?: Skill[]) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      child.kill();
      if (error) reject(error);
      else resolveList(skills);
    }
    function send(message: object) {
      child.stdin.write(JSON.stringify(message) + "\n");
    }
    child.on("error", (e: NodeJS.ErrnoException) => finish(e.code === "ENOENT" ? undefined : e));
    child.stdin.on("error", () => finish(new Error("Codex 技能查询失败")));
    child.on("exit", () => finish(new Error("Codex 未返回技能列表")));
    lines.on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.error) return finish(new Error(msg.error.message));
        if (msg.id === 1) {
          send({ method: "initialized", params: {} });
          send({ id: 2, method: "skills/list", params: { cwds: [cwd], forceReload: true } });
        } else if (msg.id === 2) {
          const skills = msg.result?.data?.[0]?.skills;
          if (!Array.isArray(skills)) throw new Error("Codex 未返回技能列表");
          finish(undefined, skills);
        }
      } catch (error) {
        finish(error as Error);
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "grill_by_jev", version: "1" } } });
  });
}

export async function discover(options: Discovery) {
  if (options.agent === "codex" && !options.root && !options.skills) {
    return { ...options, skills: await codexSkills(options.cwd) };
  }
  return options;
}

export function claudeHook(event: {
  hook_event_name?: string; expansion_type?: string; command_name?: string; cwd?: string;
}) {
  if (event.hook_event_name !== "UserPromptExpansion" || event.expansion_type !== "slash_command") return {};
  const command = event.command_name ?? "";
  const plugin = command.startsWith(pluginName + ":") ? pluginName : "";
  const entry = commands.find((name) => command === (plugin ? plugin + ":" : "") + name);
  if (!entry) return {};
  const result = checkMatt(entry, { agent: "claude", cwd: event.cwd ?? process.cwd(), plugin });
  if (!result.compatible) return {};
  return { hookSpecificOutput: {
    hookEventName: "UserPromptExpansion",
    additionalContext: `本次直接调用 ${command}，已检查本机 Matt 技能。先读取 ${JSON.stringify(skillPath)}，按其中的 Matt 接入说明与原技能共同完成一次 grill。保留原入口的调用，仅由 grill-by-jev 脚本决定本轮提问和代定。已核对的源文件：${JSON.stringify(result.files)}`,
  } };
}

type Input = { type: string; text?: string; name?: string; path?: string };

// For Codex App Server clients that control turn/start. Pass the active skills/list
// entry for this cwd, refreshed on skills/changed and at the next invocation.
export function withGrillByJev<T extends { input: Input[] }>(params: T, skills: Skill[]): T {
  const selected = params.input.filter((i) => i.type === "skill");
  if (selected.length > 1) return params;
  const text = params.input.find((i) => i.type === "text")?.text ?? "";
  const typed = /^\s*[$/](grill-me|grill-with-docs)(?=\s|$)/.exec(text)?.[1];
  const entry = commands.find((name) => name === (selected[0]?.name ?? typed));
  if (!entry || (typed && entry !== typed)) return params;
  const available = skills.filter((s) => s.enabled !== false);
  const targets = available.filter((s) => s.name === entry &&
    (!selected[0] || (selected[0].path && sameSkillFile(s.path, selected[0].path))));
  const additions = available.filter((s) => s.name === "grill-by-jev");
  if (targets.length !== 1 || additions.length !== 1) return params;
  const chosen = targets[0]!;
  const extra = additions[0]!;
  const result = checkMatt(entry, { agent: "codex", cwd: process.cwd(), skills, selected: chosen.path });
  if (!result.compatible) return params;
  const asInput = (s: Skill) => ({ type: "skill", name: s.name, path: s.path });
  return { ...params, input: [...params.input, ...(selected.length ? [] : [asInput(chosen)]), asInput(extra)] };
}

async function main(args: string[]) {
  if (args[0] === "hook") {
    try { return claudeHook(JSON.parse(readFileSync(0, "utf8"))); }
    catch { return {}; } // A broken hook must not block the original skill.
  }
  const [agent, entry, ...rest] = args;
  if ((agent !== "codex" && agent !== "claude") ||
      ![...commands, "grill-by-jev"].includes(entry ?? "") ||
      (rest.length && (rest.length !== 2 || !["--root", "--selected"].includes(rest[0]!) || !rest[1]))) {
    throw new Error("Usage: bridge.ts <codex|claude> <grill-me|grill-with-docs|grill-by-jev> [--root <Matt directory> | --selected <entry SKILL.md>]");
  }
  try {
    const options = await discover({ agent, cwd: process.cwd(),
      ...(rest[0] === "--selected" ? { selected: rest[1] } : { root: rest[1] }) });
    return checkMatt(entry as Entry, options);
  } catch (error) {
    return { entry, compatible: false, action: entry === "grill-by-jev" ? "standalone" : "native",
      issues: [(error as Error).message] };
  }
}

if (process.argv[1] && sameSkillFile(process.argv[1], import.meta.filename)) {
  main(process.argv.slice(2)).then((data) => console.log(JSON.stringify(data))).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
