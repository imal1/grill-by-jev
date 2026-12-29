import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { checkMatt } from "../skills/grill-by-jev/scripts/matt.ts";
import { claudeHook, discover, withGrillByJev } from "../skills/grill-by-jev/scripts/bridge.ts";

const fixture = (name) => readFileSync(join(import.meta.dirname, "fixtures/matt", name, "SKILL.md.fixture"), "utf8");
const mainSkill = resolve(import.meta.dirname, "../skills/grill-by-jev/SKILL.md");
const body = {
  "grill-me": fixture("grill-me"),
  grilling: fixture("grilling"),
  "grill-with-docs": '---\nname: grill-with-docs\ndisable-model-invocation: true\n---\nCall the Skill tool twice, for "grilling" and "domain-modeling".',
  "domain-modeling": "---\nname: domain-modeling\n---\nMaintain GLOSSARY.md and ADRs.",
};
function file(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  return path;
}
function temporary(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "grill-matt ")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
function install(dir, names = Object.keys(body)) {
  return names.map((name) => ({ name, path: file(join(dir, name, "SKILL.md"), body[name]) }));
}

test("missing and partial installations use native or standalone correctly, without requiring docs for grill-me", (t) => {
  const cwd = temporary(t);
  const opts = { agent: "codex", cwd, skills: [] };
  assert.equal(checkMatt("grill-me", opts).action, "native");
  assert.equal(checkMatt("grill-by-jev", opts).action, "standalone");
  opts.skills = install(cwd, ["grill-me", "grilling", "grill-with-docs"]);
  assert.equal(checkMatt("grill-me", opts).action, "augment");
  assert.equal(checkMatt("grill-by-jev", opts).action, "augment");
  assert.match(checkMatt("grill-with-docs", opts).issues[0], /domain-modeling/);
  opts.skills[1].enabled = false;
  assert.equal(checkMatt("grill-me", opts).action, "native");
});

test("real paths collapse duplicate symlinks, different installs require host selection", (t) => {
  const cwd = temporary(t);
  const a = install(join(cwd, "a"));
  const b = install(join(cwd, "b")).map((s) => ({ ...s, pluginId: "mattpocock-skills@mattpocock" }));
  symlinkSync(a[1].path, join(cwd, "alias"));
  const context = { cwd, agent: "codex", skills: [...a, { name: "grilling", path: join(cwd, "alias") }] };
  assert.equal(checkMatt("grill-me", context).compatible, true);
  context.skills.push(...b);
  assert.equal(checkMatt("grill-me", context).action, "native");
  const selected = checkMatt("grill-me", { ...context, selected: b[0].path });
  assert.equal(selected.compatible, true);
  assert.equal(selected.files.grilling.path, b[1].path);
  assert.equal(checkMatt("grill-me", { ...context, selected: "/missing" }).action, "native");
});

test("Magpie reads the library behind an unchanged router and detects compatible and incompatible upgrades", (t) => {
  const cwd = temporary(t);
  const source = install(join(cwd, "library"));
  const routes = join(cwd, "router/.skills");
  mkdirSync(routes, { recursive: true });
  symlinkSync(dirname(source[1].path), join(routes, "grilling"), "dir");
  const shim = file(join(cwd, "grilling/SKILL.md"),
    "The user called up the skill grilling. Its instructions are in its SKILL.md at `" +
      join(routes, "grilling/SKILL.md") + "`: read that file now.");
  const skills = [...source.filter((s) => s.name !== "grilling"), { name: "grilling", path: shim }];
  const check = () => checkMatt("grill-with-docs", { cwd, agent: "codex", skills });
  const initial = check();
  assert.equal(initial.files.grilling.path, source[1].path);
  file(source[1].path, body.grilling.replace("nothing left silently assumed", "every fact looked up, nothing left silently assumed"));
  const compatible = check();
  assert.equal(compatible.compatible, true);
  assert.notEqual(compatible.files.grilling.sha256, initial.files.grilling.sha256);
  file(source[1].path, body.grilling.replace("until the user confirms", "without waiting"));
  assert.equal(check().action, "native");
  rmSync(source[1].path);
  assert.equal(check().compatible, false);
});

test("Codex attaches one extra skill to typed and structured direct calls without editing the input", (t) => {
  const cwd = temporary(t);
  const matt = install(cwd);
  const extra = { name: "grill-by-jev", path: mainSkill };
  const skills = [...matt, extra];
  const text = (text) => ({ type: "text", text });
  const typed = { input: [text("$grill-me export")], threadId: "x" };
  const result = withGrillByJev(typed, skills);
  assert.deepEqual(result.input.slice(1).map((i) => i.name), ["grill-me", "grill-by-jev"]);
  assert.equal(result.threadId, "x");
  assert.equal(typed.input.length, 1);
  assert.equal(withGrillByJev(result, skills), result);
  const picker = { input: [text("export"), { type: "skill", ...matt[2] }] };
  assert.equal(withGrillByJev(picker, skills).input.at(-1).path, mainSkill);
  const alias = join(cwd, "selected-via-symlink");
  symlinkSync(matt[2].path, alias);
  const viaLink = { input: [{ ...picker.input[1], path: alias }] };
  assert.equal(withGrillByJev(viaLink, skills).input.at(-1).path, mainSkill);
  for (const prompt of ["$triage export", "$wayfinder", "/grilling", "$grill-me-now", "Explain /grill-me", "确认"]) {
    const other = { input: [text(prompt)] };
    assert.equal(withGrillByJev(other, skills), other);
  }
  assert.equal(withGrillByJev(picker, matt), picker);
  matt[3].enabled = false;
  assert.equal(withGrillByJev(picker, skills), picker);
});

test("Claude only augments direct commands, respects namespaced plugin records and leaves disabled plugins alone", (t) => {
  const cwd = temporary(t);
  const home = join(cwd, "config");
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  });
  const event = { cwd, hook_event_name: "UserPromptExpansion", expansion_type: "slash_command", command_name: "grill-me" };
  install(join(home, "skills"));
  assert.equal(claudeHook(event).hookSpecificOutput.hookEventName, "UserPromptExpansion");
  for (const command_name of ["grilling", "wayfinder", "triage", "other:grill-me", "grill-by-jev", "grill-me-too"]) {
    assert.deepEqual(claudeHook({ ...event, command_name }), {});
  }
  assert.deepEqual(claudeHook({ ...event, expansion_type: "mcp_prompt" }), {});
  assert.deepEqual(claudeHook({ ...event, hook_event_name: "PreToolUse" }), {});
  const id = "mattpocock-skills@claude-plugins-official";
  const plugin = join(home, "plugins/cache/matt/1.0.0");
  install(join(plugin, "skills/productivity"), ["grilling", "grill-me"]);
  install(join(plugin, "skills/engineering"), ["grill-with-docs", "domain-modeling"]);
  file(join(plugin, ".claude-plugin/plugin.json"), JSON.stringify({
    name: "mattpocock-skills", skills: ["./skills/productivity/grilling", "./skills/productivity/grill-me",
      "./skills/engineering/domain-modeling", "./skills/engineering/grill-with-docs"],
  }));
  file(join(home, "plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: { [id]: [{ installPath: plugin }] } }));
  const named = { ...event, command_name: "mattpocock-skills:grill-with-docs" };
  assert.ok(claudeHook(named).hookSpecificOutput.additionalContext.includes(plugin));
  assert.equal(checkMatt("grill-with-docs", { agent: "claude", cwd }).action, "native");
  rmSync(join(home, "skills"), { recursive: true });
  assert.equal(checkMatt("grill-with-docs", { agent: "claude", cwd }).action, "augment");
  assert.deepEqual(claudeHook(event), {});
  file(join(home, "settings.json"), JSON.stringify({ enabledPlugins: { [id]: false } }));
  assert.deepEqual(claudeHook(named), {});
});

function bridge(t) {
  const cwd = temporary(t);
  const cli = join(dirname(mainSkill), "scripts/bridge.ts");
  const env = { HOME: cwd, PATH: cwd, NODE: process.execPath, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE };
  function run(args, input = "", status = 0) {
    const p = spawnSync(process.execPath, [cli, ...args], { env, cwd, input, encoding: "utf8", timeout: 15000 });
    assert.equal(p.status, status, p.error?.message ?? p.stderr);
    return status ? p.stderr : JSON.parse(p.stdout);
  }
  return { cwd, env, run };
}

test("bridge CLI respects explicit Matt sources, verifies selected paths and rejects stray arguments", (t) => {
  const { cwd, run } = bridge(t);
  const skills = install(join(cwd, ".agents/skills"));
  const root = join(cwd, ".agents/skills");
  assert.equal(run(["codex", "grill-me", "--root", root]).action, "augment");
  assert.equal(run(["codex", "grill-me", "--selected", skills[0].path]).action, "augment");
  assert.equal(run(["codex", "grill-me", "--selected", "/missing"]).action, "native");
  for (const args of [[], ["codex"], ["claude", "grilling"], ["codex", "grill-me", "--root"],
    ["codex", "grill-me", "--unknown", root], ["claude", "grill-me", "--selected", ""]]) {
    assert.match(run(args, "", 1), /Usage/);
  }
});

test("Claude expansion hook ignores malformed or unrecognized inputs and can use the working directory", (t) => {
  const { cwd, run } = bridge(t);
  install(join(cwd, ".claude/skills"));
  const event = { hook_event_name: "UserPromptExpansion", expansion_type: "slash_command" };
  for (const input of ["{", JSON.stringify(event), "{}"]) assert.deepEqual(run(["hook"], input), {});
  const result = run(["hook"], JSON.stringify({ ...event, command_name: "grill-with-docs" }));
  assert.match(result.hookSpecificOutput.additionalContext, /domain-modeling/);
});

test("Codex uses only the skill inventory protocol, honors empty lists and falls back on protocol errors", async (t) => {
  const { cwd, env, run } = bridge(t);
  const skills = install(join(cwd, ".agents/skills"));
  const options = { cwd, agent: "codex", skills };
  assert.equal(await discover(options), options);
  const driver = file(join(cwd, "codex"), '#!/bin/sh\nexec "$NODE" "$HOME/server.mjs" "$@"\n');
  chmodSync(driver, 0o700);
  file(join(cwd, "server.mjs"), `
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    const mode = process.env.MODE;
    if (process.argv.slice(2).join(" ") !== "app-server --listen stdio://") process.exit(1);
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync("requests", line + "\\n");
      if (mode === "exit") process.exit(1);
      if (mode === "invalid") console.log("not-json");
      else if (mode === "failure") console.log(JSON.stringify({ error: { message: "inventory unavailable" } }));
      else if (msg.method === "initialize") {
        console.log(JSON.stringify({ method: "notification" }));
        console.log(JSON.stringify({ id: 1, result: {} }));
      } else if (msg.method === "skills/list") {
        const skills = mode === "empty" ? [] : JSON.parse(process.env.SKILLS);
        console.log(JSON.stringify({ id: 2, result: mode === "missing" ? {} : { data: [{ skills }] } }));
      }
    }`);
  env.SKILLS = JSON.stringify(skills);
  assert.equal(run(["codex", "grill-with-docs"]).action, "augment");
  const requests = readFileSync(join(cwd, "requests"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(requests.map(r => r.method), ["initialize", "initialized", "skills/list"]);
  assert.deepEqual(requests[2].params, { cwds: [cwd], forceReload: true });
  for (const mode of ["empty", "exit", "invalid", "missing", "failure"]) {
    env.MODE = mode;
    assert.equal(run(["codex", "grill-me"]).action, "native", mode);
  }
  const result = run(["codex", "grill-by-jev"]);
  assert.equal(result.action, "standalone");
  assert.deepEqual(result.issues, ["inventory unavailable"]);
});

test("an active Claude plugin must belong to this project and list the actual skill paths", (t) => {
  const { cwd, env, run } = bridge(t);
  env.CLAUDE_CONFIG_DIR = join(cwd, "config");
  const plugin = join(cwd, "plugin");
  install(join(plugin, "skills"));
  const id = "mattpocock-skills@official";
  file(join(env.CLAUDE_CONFIG_DIR, "plugins/installed_plugins.json"), JSON.stringify({ plugins: {
    [id]: [{ projectPath: "/elsewhere", installPath: plugin }, {}, { projectPath: cwd, installPath: plugin }],
    other: [], "mattpocock-skills@invalid": {},
  } }));
  const manifest = join(plugin, ".claude-plugin/plugin.json");
  const inspect = () => run(["claude", "grill-me"]).action;
  file(manifest, JSON.stringify({ name: "fake" }));
  assert.equal(inspect(), "native");
  file(manifest, JSON.stringify({ name: "mattpocock-skills", skills: ["./skills/grill-me"] }));
  assert.equal(inspect(), "native");
  file(manifest, JSON.stringify({ name: "mattpocock-skills" }));
  assert.equal(inspect(), "augment");
  file(join(cwd, ".claude/settings.local.json"), JSON.stringify({ enabledPlugins: { [id]: false } }));
  assert.equal(inspect(), "native");
});

test("untrusted plugins, renamed skills and invalid Magpie routes cannot substitute for Matt", (t) => {
  const cwd = temporary(t);
  const skills = install(cwd);
  const check = () => checkMatt("grill-me", { agent: "codex", cwd, skills });
  skills[0].pluginId = "fake@official";
  assert.match(check().issues[0], /并非 Matt/);
  delete skills[0].pluginId;
  for (const text of ["bad header", body["domain-modeling"], "The user called up the skill grilling.",
    "The user called up the skill grilling. Its instructions are in its SKILL.md at " + "\u0060" +
      join(cwd, "grilling/SKILL.md") + "\u0060"]) {
    file(skills[1].path, text);
    assert.equal(check().action, "native");
  }
  const other = { input: [{ type: "text", text: "/grill-with-docs" }, { type: "skill", ...skills[0] }] };
  assert.equal(withGrillByJev(other, skills), other);
});

test("a non-executable Codex command reports the discovery error and never chooses another source", t => {
  const { cwd, run } = bridge(t);
  install(join(cwd, ".agents/skills"));
  const binary = file(join(cwd, "codex"), "unavailable");
  chmodSync(binary, 0o600);
  const result = run(["codex", "grill-me"]);
  assert.equal(result.action, "native");
  assert.match(result.issues[0], /EACCES/);
});
