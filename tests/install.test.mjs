import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const source = join(root, "skills/grill-by-jev");
const text = (path) => readFileSync(path, "utf8");
function put(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}
function client(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "Matt's skills ")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { HOME: cwd, PATH: process.env.PATH, TMPDIR: cwd, USERPROFILE: cwd,
    CLAUDE_CONFIG_DIR: join(cwd, "cc"), CODEX_HOME: join(cwd, "cx") };
  if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  const run = (...args) => spawnSync(process.execPath, [join(root, "install.mjs"), ...args],
    { cwd, env, encoding: "utf8", timeout: 20000 });
  function ok(...args) {
    const proc = run(...args);
    assert.equal(proc.status, 0, proc.stderr);
    return proc.stdout;
  }
  return { cwd, env, ok, run, cc: env.CLAUDE_CONFIG_DIR, cx: env.CODEX_HOME };
}

test("a shared project install works without a checkout and setup never owns the agent links", (t) => {
  const { cwd, env, cc, cx } = client(t);
  const project = join(cwd, "my app");
  const shared = join(project, ".agents/skills/grill-by-jev");
  const claude = join(project, ".claude/skills/grill-by-jev");
  const agents = join(project, "AGENTS.md");
  const settings = join(project, ".claude/settings.local.json");
  put(join(project, "package.json"), '{"type":"commonjs"}');
  put(agents, "Project rules\n");
  put(settings, '{"theme":"dark"}');
  cpSync(source, shared, { recursive: true });
  mkdirSync(dirname(claude), { recursive: true });
  symlinkSync(shared, claude, "dir");
  const run = (script, ...args) => {
    const proc = spawnSync(process.execPath, [join(shared, "scripts", script), ...args],
      { cwd: project, env, encoding: "utf8" });
    assert.equal(proc.status, 0, proc.stderr);
    return proc.stdout;
  };
  assert.equal(JSON.parse(run("grill.ts", "models")).default.model, "jev-latest");
  assert.equal(text(agents), "Project rules\n");
  run("setup.mjs", "install", "--agent", "all", "--dry-run");
  assert.equal(text(agents), "Project rules\n");
  run("setup.mjs", "install", "--agent", "all");
  run("setup.mjs", "install", "--agent", "all");
  assert.equal(text(agents).match(/grill-by-jev:begin/g).length, 1);
  assert.ok(!text(agents).includes(cwd));
  assert.equal(JSON.parse(text(settings)).hooks.UserPromptExpansion.length, 1);
  env.PATH = cwd; // Exercise local discovery without starting the user's Codex.
  assert.deepEqual(JSON.parse(run("setup.mjs", "doctor")).map(({ agent, installed }) => [agent, installed]),
    [["codex", true], ["claude", true]]);
  run("setup.mjs", "uninstall", "--agent", "all");
  assert.equal(text(agents), "Project rules\n");
  assert.deepEqual(JSON.parse(text(settings)), { theme: "dark" });
  assert.equal(realpathSync(claude), shared);
  assert.ok(!existsSync(cc) && !existsSync(cx));
  assert.ok(!existsSync(join(shared, "node_modules")));
});

test("global skills installs work from the shared Codex folder and from standalone Claude copies", (t) => {
  const { cwd, env, cc, cx } = client(t);
  const shared = join(cwd, ".agents/skills/grill-by-jev");
  const claude = join(cc, "skills/grill-by-jev");
  for (const [skill, agent] of [[shared, "codex"], [claude, "claude"]]) {
    cpSync(source, skill, { recursive: true });
    const run = (operation) => {
      const proc = spawnSync(process.execPath, [join(skill, "scripts/setup.mjs"), operation, "--agent", agent],
        { cwd, env, encoding: "utf8" });
      assert.equal(proc.status, 0, proc.stderr);
      return proc.stdout;
    };
    run("install");
    if (agent === "codex") {
      assert.ok(text(join(cx, "AGENTS.md")).includes(shared));
      assert.ok(!existsSync(join(cx, "skills/grill-by-jev")));
    } else {
      assert.equal(JSON.parse(run("doctor")).installed, true);
    }
    run("uninstall");
    assert.ok(existsSync(join(skill, "SKILL.md")));
    assert.ok(!existsSync(agent === "codex" ? join(cx, "AGENTS.md") : join(cc, "settings.json")));
  }
  assert.ok(!existsSync(join(cwd, "AGENTS.md")));
});

test("uninstall preserves empty pre-existing files and changes made after setup", (t) => {
  const { ok, cc, cx } = client(t);
  const agents = join(cx, "AGENTS.md");
  const settings = join(cc, "settings.json");
  put(agents, "");
  ok("install", "--agent", "all");
  ok("install", "--agent", "all");
  put(settings, JSON.stringify({ ...JSON.parse(text(settings)), theme: "dark" }));
  ok("uninstall", "--agent", "all");
  assert.equal(text(agents), "");
  assert.deepEqual(JSON.parse(text(settings)), { theme: "dark" });
});

test("preview and repeated install/uninstall preserve other user instructions, settings and hooks", (t) => {
  const { ok, cc, cx } = client(t);
  ok("--agent", "all", "--dry-run");
  assert.ok(!existsSync(cc) && !existsSync(cx));
  const config = join(cc, "settings.json");
  const agents = join(cx, "AGENTS.md");
  const user = { theme: "dark", hooks: { UserPromptExpansion: [
    { matcher: "deploy", hooks: [{ type: "command", command: "unrelated" }] },
  ] } };
  put(config, JSON.stringify(user));
  const original = "<!-- magpie:begin -->\nUser instructions\n<!-- magpie:end -->\n";
  put(agents, original);
  ok();
  const state = [text(config), text(agents)];
  ok();
  assert.deepEqual([text(config), text(agents)], state);
  assert.equal(JSON.parse(text(config)).hooks.UserPromptExpansion.length, 2);
  assert.equal(text(agents).match(/grill-by-jev:begin/g).length, 1);
  for (const home of [cc, cx]) {
    assert.equal(realpathSync(join(home, "skills/grill-by-jev")), realpathSync(source));
    assert.ok(!existsSync(join(home, "skills/grilling")));
  }
  put(agents, text(agents) + "More instructions\n");
  put(config, JSON.stringify({ ...JSON.parse(text(config)), later: 123 }));
  ok("uninstall");
  ok("uninstall");
  assert.equal(text(agents), original + "More instructions\n");
  assert.deepEqual(JSON.parse(text(config)), { ...user, later: 123 });
  for (const home of [cc, cx]) assert.ok(!existsSync(join(home, "skills/grill-by-jev")));
});

test("the effective Codex override is used without touching an existing Magpie block", (t) => {
  const { ok, cx } = client(t);
  const override = join(cx, "AGENTS.override.md");
  const base = join(cx, "AGENTS.md");
  put(override, "Real instructions");
  put(base, "Legacy instructions\n");
  ok("--agent", "codex");
  assert.match(text(override), /grill-by-jev:begin/);
  assert.equal(text(base), "Legacy instructions\n");
  ok("uninstall", "--agent", "codex");
  assert.equal(text(override), "Real instructions");
});

test("a conflicting installation, malformed settings or incomplete markers abort before changing any client", (t) => {
  const { run, cx, cc } = client(t);
  const foreign = join(cc, "skills/grill-by-jev");
  mkdirSync(dirname(foreign), { recursive: true });
  symlinkSync(dirname(foreign), foreign, "dir");
  assert.notEqual(run("--agent", "all").status, 0);
  assert.ok(!existsSync(cx));
  assert.ok(existsSync(foreign));
  rmSync(foreign);
  put(join(cc, "settings.json"), "{bad");
  assert.notEqual(run("--agent", "all").status, 0);
  assert.ok(!existsSync(cx));
  put(join(cx, "AGENTS.md"), "<!-- grill-by-jev:begin -->\nkeep");
  assert.notEqual(run("--agent", "codex").status, 0);
  assert.ok(!existsSync(join(cx, "skills")));
  assert.equal(text(join(cx, "AGENTS.md")), "<!-- grill-by-jev:begin -->\nkeep");
});

test("doctor only inherits Magpie for its managed copy and respects explicit credentials", (t) => {
  const { ok, cwd, env } = client(t);
  const magpie = join(cwd, ".config/magpie");
  const managed = join(magpie, "library/skills/grill-by-jev");
  const doctor = () => JSON.parse(ok("doctor", "--agent", "claude"));
  put(join(magpie, "gateway.json"), JSON.stringify({ addr: "127.0.0.1:3425" }));
  put(join(managed, "SKILL.md"), "other install");
  assert.equal(doctor().jevSource, "direct");
  rmSync(managed, { recursive: true });
  symlinkSync(source, managed, "dir");
  const shared = doctor();
  assert.equal(shared.jevSource, "magpie");
  assert.equal(shared.jevModel, "typesafe/jev-latest");
  assert.equal(shared.keyInEnv, false);
  env.TYPESAFE_API_KEY = "test-secret";
  const direct = doctor();
  assert.equal(direct.jevSource, "direct");
  assert.ok(!JSON.stringify(direct).includes(env.TYPESAFE_API_KEY));
});

test("installed Claude hook works in paths containing spaces and quotes and never echoes the user prompt", (t) => {
  const { ok, cc, cwd, env } = client(t);
  const paths = ["grill-me", "grilling"].map((name) => {
    const target = join(cc, "skills", name, "SKILL.md");
    put(target, text(join(import.meta.dirname, "fixtures/matt", name, "SKILL.md.fixture")));
    return target;
  });
  const original = paths.map(text);
  ok("--agent", "claude");
  const group = JSON.parse(text(join(cc, "settings.json"))).hooks.UserPromptExpansion[0];
  const decision = (command_name) => {
    assert.equal(new RegExp(group.matcher).test(command_name), command_name === "grill-me");
    const input = JSON.stringify({ cwd, hook_event_name: "UserPromptExpansion", expansion_type: "slash_command",
      command_name, command_args: "PRIVATE", prompt: "PRIVATE" });
    const proc = spawnSync(group.hooks[0].command, { cwd, env, input, encoding: "utf8", shell: true });
    assert.equal(proc.status, 0, proc.stderr);
    assert.ok(!proc.stdout.includes("PRIVATE"));
    return JSON.parse(proc.stdout);
  };
  assert.ok(decision("grill-me").hookSpecificOutput.additionalContext.includes("grill-by-jev"));
  assert.deepEqual(decision("triage"), {});
  const report = JSON.parse(ok("doctor", "--agent", "claude"));
  assert.deepEqual(report.entries.map((e) => e.action), ["augment", "native"]);
  ok("uninstall", "--agent", "claude");
  assert.deepEqual(paths.map(text), original);
});
