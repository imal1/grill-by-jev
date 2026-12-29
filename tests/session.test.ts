import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const skill = join(import.meta.dirname, "../skills/grill-by-jev");
const brief = { topic: "账单导出", brief: "给账单列表加个 CSV 导出。" };

function sandbox(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "grill cli "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const installed = join(cwd, ".agents/skills/grill-by-jev");
  mkdirSync(join(cwd, ".agents/skills"), { recursive: true });
  symlinkSync(skill, installed, "dir");
  const cli = join(installed, "scripts/grill.ts");
  const env: NodeJS.ProcessEnv = { HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd, TYPESAFE_API_KEY: "offline-test",
    TYPESAFE_BASE_URL: "http://127.0.0.1:1" };
  if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  function run(command: string, args: string[] = [], input: unknown = {}) {
    return new Promise<Record<string, any>>((done, reject) => {
      const proc = execFile(process.execPath, [cli, command, ...args], { cwd, env, timeout: 10000 },
        (error, stdout, stderr) => {
          if (error) return reject(new Error(stderr || error.message));
          try { done(JSON.parse(stdout)); } catch (e) { reject(e); }
        });
      proc.stdin!.end(typeof input === "string" ? input : JSON.stringify(input));
    });
  }
  return { cwd, env, run, installed, cli };
}

const sessionDir = (home: string, id: string) => join(home, ".local/state/grill-by-jev/sessions", id);

test("two invocations in the same project have no implicit current tree, even with a legacy .grill file", async (t) => {
  const { cwd, run } = sandbox(t);
  mkdirSync(join(cwd, ".grill"));
  const legacy = join(cwd, ".grill", "tree.json");
  writeFileSync(legacy, "untouched");
  const [first, second] = await Promise.all([run("init", [], brief), run("init", [], { ...brief, topic: "other" })]);
  assert.notEqual(first.session, second.session);
  assert.deepEqual(first.args, ["--session", first.session]);
  assert.equal((await run("status", first.args)).topic, brief.topic);
  assert.equal((await run("status", second.args)).topic, "other");
  if (process.platform !== "win32") {
    const path = sessionDir(cwd, first.session);
    assert.equal(statSync(path).mode & 0o777, 0o700);
    assert.equal(statSync(join(path, "tree.json")).mode & 0o777, 0o600);
  }
  await assert.rejects(run("status"), /--session/);
  await assert.rejects(run("cancel", ["--session", "../.grill"]), /session id/);
  await assert.rejects(run("status", [...second.args, "--file", legacy]), /exactly one/);
  await assert.rejects(run("init", first.args, brief), /creates a new session/);
  await run("cancel", first.args);
  await assert.rejects(run("status", first.args), /No tree/);
  assert.equal((await run("status", second.args)).topic, "other");
  await run("cancel", second.args);
  assert.equal(readFileSync(legacy, "utf8"), "untouched");
});

test("explicit files stay resumable after confirmation and cannot be cancelled as temporary sessions", async (t) => {
  const { run, cwd } = sandbox(t);
  const args = ["--file", ".grill/tree.json"];
  await run("init", args, brief);
  await assert.rejects(run("init", args, brief), /already exists/);
  await assert.rejects(run("cancel", args), /temporary/);
  await run("close", args);
  await run("confirm", args, { reply: "确认", quote: "确认" });
  assert.equal((await run("status", args)).phase, "confirmed");
  assert.ok(existsSync(join(cwd, ".grill/tree.json")));
});

test("session cleanup refuses linked trees and leaves unrelated files alone", async (t) => {
  const { run, cwd } = sandbox(t);
  const { args, session } = await run("init", [], brief);
  const dir = sessionDir(cwd, session);
  writeFileSync(join(dir, "keep"), "unrelated");
  await run("cancel", args);
  assert.equal(readFileSync(join(dir, "keep"), "utf8"), "unrelated");
  const target = join(cwd, "unrelated.json");
  writeFileSync(target, "untouched");
  symlinkSync(target, join(dir, "tree.json"));
  await assert.rejects(run("cancel", args), /linked/);
  assert.equal(readFileSync(target, "utf8"), "untouched");
});

test("Magpie uses the current loopback gateway without a provider key and refuses redirects and remote addresses", async (t) => {
  const { cwd, env, run, installed } = sandbox(t);
  delete env.TYPESAFE_API_KEY;
  delete env.TYPESAFE_BASE_URL;
  env.XDG_CONFIG_HOME = join(cwd, "custom-config");
  const root = join(env.XDG_CONFIG_HOME, "magpie");
  const gateway = join(root, "gateway.json");
  mkdirSync(join(root, "library/skills"), { recursive: true });
  symlinkSync(installed, join(root, "library/skills/grill-by-jev"), "dir");
  const requests: string[] = [];
  let redirect = false;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(req.url + " " + JSON.parse(raw).model);
    if (redirect) return res.writeHead(307, { location: "/forwarded" }).end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model: "jev-test", answers: { check: { type: "noul", noul: 0.99 } } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const addr = "127.0.0.1:" + address.port;
  assert.equal((await run("models")).jev.model, "typesafe/jev-latest");
  for (const invalid of [undefined, 12, "example.com:3425", addr + "@example.com", "127.0.0.1:65536"]) {
    if (invalid) writeFileSync(gateway, JSON.stringify({ addr: invalid }));
    const { jev } = await run("doctor");
    assert.equal(jev.ok, false);
    assert.match(jev.error, /Magpie/);
  }
  writeFileSync(gateway, JSON.stringify({ addr }));
  env.NODE_USE_ENV_PROXY = "1";
  env.HTTP_PROXY = "http://127.0.0.1:1";
  const { jev } = await run("doctor");
  assert.equal(jev.source, "magpie");
  assert.equal(jev.ok, true);
  assert.deepEqual(requests, ["/v1/systemone typesafe/jev-latest"]);
  delete env.NODE_USE_ENV_PROXY;
  delete env.HTTP_PROXY;
  env.TYPESAFE_BASE_URL = "http://" + addr;
  assert.equal((await run("doctor")).jev.source, "direct");
  assert.equal(requests[1], "/v1/systemone jev-latest");
  delete env.TYPESAFE_BASE_URL;
  redirect = true;
  assert.equal((await run("doctor")).jev.ok, false);
  assert.ok(requests.every((req) => req.startsWith("/v1/systemone ")));
});

test("a full CLI interview uses the System One endpoint against loopback, confirms and removes only its own tree", async (t) => {
  const { env, run, cwd } = sandbox(t);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (b) => { raw += b; });
    req.on("end", () => {
      requests.push(req.url!);
      const { questions, state } = JSON.parse(raw);
      const answers = Object.fromEntries(Object.keys(questions).map((key) => [key, {
        type: "noul", noul: state.items || ["check", "name__low_stakes", "range__protected"].includes(key) ? 0.98 : 0.01,
      }]));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model: "test-jev", answers }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  env.TYPESAFE_BASE_URL = "http://127.0.0.1:" + addr.port;
  assert.equal((await run("doctor")).jev.ok, true);
  const { args, session } = await run("init", [], brief);
  await run("add", args, { nodes: [
    { id: "name", title: "文件名", question: "使用日期？", recommendation: "日期", depends_on: [] },
    { id: "range", title: "导出范围", question: "导出全部筛选结果？", recommendation: "全部筛选结果", depends_on: [] },
  ] });
  const round = await run("next", args);
  assert.equal(round.adopted[0].id, "name");
  assert.equal(round.ask[0].id, "range");
  const reply = "同意，D1 改成时间。";
  await run("answer", args, { reply, answers: [{ label: "Q1", accept: true, quote: "同意" }],
    overturn: [{ label: "D1", decision: "时间", quote: "D1 改成时间" }] });
  assert.equal((await run("next", args)).frontier_empty, true);
  assert.equal((await run("close", args)).phase, "awaiting_confirmation");
  await assert.rejects(run("confirm", args, { reply: "等一下", quote: "确认" }), /quote/);
  const ok = await run("confirm", args, { reply: "确认", quote: "确认" });
  assert.equal(ok.confirmed, true);
  assert.match(ok.decisions_markdown, /全部筛选结果/);
  assert.match(ok.decisions_markdown, /改成时间/);
  assert.ok(!existsSync(sessionDir(cwd, session)));
  assert.ok(!existsSync(join(cwd, ".grill")));
  assert.ok(requests.length >= 3 && requests.every((url) => url === "/v1/systemone"));
});

test("a standalone install explains missing JEV credentials and preserves retries, thresholds and input limits", async (t) => {
  const { env, run } = sandbox(t);
  delete env.TYPESAFE_API_KEY;
  delete env.TYPESAFE_BASE_URL;
  const missing = await run("doctor");
  assert.equal(missing.jev.ok, false);
  assert.match(missing.jev.error, /TYPESAFE_API_KEY.*typesafe\/jev-latest/);
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (++calls === 1) return res.writeHead(429, { "Retry-After": "0" }).end();
    if (calls > 2) return res.writeHead(401).end("private-test");
    res.end(JSON.stringify({ answers: { check: { type: "noul", noul: 0.99 } } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  env.TYPESAFE_BASE_URL = "http://127.0.0.1:" + addr.port;
  env.JEV_AUTO_THRESHOLD = "0.94";
  env.JEV_REVIEW_THRESHOLD = "0.7";
  const report = await run("doctor");
  assert.equal(report.jev.ok, true);
  assert.deepEqual(report.thresholds, { auto: 0.94, review: 0.7 });
  assert.equal(calls, 2);
  const denied = await run("doctor");
  assert.match(denied.jev.error, /401/);
  assert.ok(!JSON.stringify(denied).includes("private-test"));
  assert.equal(calls, 3);

  const { args } = await run("init", [], { ...brief, brief: "a".repeat(120_000) });
  await run("add", args, { nodes: [
    { id: "name", title: "文件名", question: "使用日期？", recommendation: "日期", depends_on: [] },
  ] });
  const round = await run("next", args);
  assert.equal(round.jev.ok, false);
  assert.match(round.jev.error, /上下文限制/);
  assert.equal(round.ask.length, 1);
  assert.equal(calls, 3);
  await run("cancel", args);
});

test("model selection is explicit, backwards compatible and fixed per interview", async (t) => {
  const { cwd, env, run } = sandbox(t);
  env.GRILL_JEV_MODEL = "jev-preview";
  assert.deepEqual((await run("models")).default, { provider: "typesafe", model: "jev-preview" });
  env.GRILL_DECISION_MODEL = "gemini-decision-2";
  assert.deepEqual((await run("models")).default, { provider: "gemini", model: "gemini-decision-2" });
  const file = join(cwd, "saved.json");
  const { decision } = await run("init", ["--file", file, "--model", "group/deciders"], brief);
  assert.deepEqual(decision, { provider: "magpie", model: "group/deciders" });
  assert.deepEqual((await run("status", ["--file", file])).decision, decision);
  const saved = readFileSync(file, "utf8");
  assert.ok(!saved.includes("offline-test") && !saved.includes("127.0.0.1"));
  await assert.rejects(run("next", ["--file", file, "--model", "jev"]), /session keeps/);
  await assert.rejects(run("init", ["--model", "https://example.com"], brief), /模型/);
  await assert.rejects(run("init", ["--model", "unknown"], brief), /模型/);
  assert.match((await run("doctor")).jev.error, /GEMINI_API_KEY/);
  assert.match((await run("doctor", ["--model", "openai:gpt-6-luna"])).jev.error, /OPENAI_API_KEY/);
});

test("parallel Gemini, OpenAI and Magpie interviews keep credentials, criteria and scores separate", async (t) => {
  const { cwd, env, run, installed } = sandbox(t);
  const root = join(cwd, ".config/magpie");
  mkdirSync(join(root, "library/skills"), { recursive: true });
  symlinkSync(installed, join(root, "library/skills/grill-by-jev"), "dir");
  const sent: Array<{ url: string; auth?: string; google?: string | string[]; body: any }> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    sent.push({ url: req.url!, auth: req.headers.authorization, google: req.headers["x-goog-api-key"], body });
    const openai = req.url === "/v1/decisions";
    const score = (name: string) => name === "q0" ? 0.99 : 0.01;
    const answers = openai
      ? body.questions.map(({ name }: { name: string }) =>
        ({ name, type: "predicate", probability: score(name) })).reverse()
      : Object.fromEntries(Object.keys(body.questions).map((id) => [id, { type: "noul", noul: score(id) }]));
    res.end(JSON.stringify({ answers, ...(openai ? { model: "served-openai" } : {}) }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const addr = "127.0.0.1:" + address.port;
  writeFileSync(join(root, "gateway.json"), JSON.stringify({ addr }));
  env.GEMINI_BASE_URL = "http://" + addr + "/v1beta/";
  env.OPENAI_BASE_URL = "http://" + addr + "/v1";
  env.GEMINI_API_KEY = "google-test";
  env.OPENAI_API_KEY = "openai-test";
  const selections = ["gemini:gemini-decision-2", "openai:gpt-6-luna", "gemini"];
  const sessions = await Promise.all(selections.map((name) => run("init", ["--model", name], brief)));
  const id = "long" + "a".repeat(90);
  env.GRILL_DECISION_MODEL = "jev";
  await Promise.all(sessions.map(async ({ args, decision, session }) => {
    await run("add", args, { nodes: [
      { id, title: "文件名", question: "用日期吗？", recommendation: "用日期", depends_on: [] },
    ] });
    const result = await run("next", args);
    assert.equal(result.jev.ok, true, result.jev.error);
    assert.equal(result.adopted[0].id, id);
    assert.equal(result.adopted[0].jev.implied, 0.99);
    const model = decision.provider === "openai" ? "served-openai" : decision.model;
    assert.equal(result.adopted[0].jev.model, model);
    assert.ok((await run("export", args)).decisions_markdown.includes(model));
    assert.deepEqual((await run("status", args)).decision, decision);
    const saved = readFileSync(join(sessionDir(cwd, session), "tree.json"), "utf8");
    assert.doesNotMatch(saved, /google-test|openai-test|offline-test|127\.0\.0\.1/);
    await run("cancel", args);
  }));
  assert.equal(sent.length, 3);
  const google = sent.find((r) => r.url === "/v1beta/decisions")!;
  const openai = sent.find((r) => r.url === "/v1/decisions")!;
  const local = sent.find((r) => r.url === "/v1/systemone")!;
  assert.deepEqual([google.auth, google.google, google.body.model], [undefined, "google-test", "gemini-decision-2"]);
  assert.deepEqual([openai.auth, openai.google, openai.body.model], ["Bearer openai-test", undefined, "gpt-6-luna"]);
  assert.deepEqual([local.auth, local.google, local.body.model], ["Bearer proxy-injected", undefined, "google/gemini-decision-2"]);
  assert.equal(JSON.parse(google.body.input).topic, brief.topic);
  assert.equal(JSON.parse(openai.body.input).topic, brief.topic);
  assert.equal(local.body.state.topic, brief.topic);
  assert.equal(openai.body.questions[0].type, "predicate");
  assert.equal(openai.body.questions[0].name, "q0");
  for (const q of [google.body.questions.q0, local.body.questions.q0, openai.body.questions[0]]) {
    assert.ok(q.instructions.includes("candidates." + id));
    assert.match(q.instructions, /not_for/);
    assert.equal(q.criteria, undefined);
  }
});

test("refusals, malformed scores and HTTP errors leave every decision to the user", async (t) => {
  const { env, run } = sandbox(t);
  let body: unknown;
  let status = 200;
  const server = createServer((_req, res) => {
    res.statusCode = status;
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  env.GEMINI_BASE_URL = env.OPENAI_BASE_URL = env.TYPESAFE_BASE_URL = "http://127.0.0.1:" + address.port;
  env.GEMINI_API_KEY = env.OPENAI_API_KEY = "private-test";
  const cases = [
    ["openai:gpt-6-luna", [{ type: "refusal", name: "q0" }]],
    ["gemini", { q0: { type: "noul", noul: "0.98" } }],
    ["gemini", { q0: { type: "noul", noul: -0.1 } }],
    ["jev", { check: { type: "noul", noul: 1.2 } }],
  ] as const;
  for (const [model, answers] of cases) {
    body = { answers };
    assert.equal((await run("doctor", ["--model", model])).jev.ok, false);
  }
  const { args } = await run("init", ["--model", "openai:gpt-6-luna"], brief);
  await run("add", args, { nodes: [
    { id: "x", title: "文件名", question: "用日期吗？", recommendation: "用日期", depends_on: [] },
  ] });
  body = { answers: ["q0", "q0", "q2"].map((name) => ({ name, type: "predicate", probability: 0.99 })) };
  const round = await run("next", args);
  assert.equal(round.jev.ok, false);
  assert.equal(round.ask.length, 1);
  assert.deepEqual(round.adopted, []);
  await run("cancel", args);
  status = 401;
  body = { error: "private-test" };
  const report = await run("doctor", ["--model", "gemini"]);
  assert.match(report.jev.error, /401/);
  assert.ok(!JSON.stringify(report).includes("private-test"));
});

test("#10 and #11 changing or cleaning TMPDIR retains the exact pending batch without a second model call", async (t) => {
  const { cwd, env, run } = sandbox(t);
  const before = join(cwd, "tmp-before");
  const after = join(cwd, "tmp-after");
  mkdirSync(before);
  mkdirSync(after);
  env.TMPDIR = before;
  env.XDG_STATE_HOME = join(cwd, "private-state");
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { questions, state } = JSON.parse(body);
    calls++;
    res.end(JSON.stringify({ answers: Object.fromEntries(Object.keys(questions).map(id =>
      [id, { type: "noul", noul: state.items ? 0.58 : 0.05 }])) }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.close(); });
  const port = server.address();
  assert.ok(port && typeof port === "object");
  env.TYPESAFE_BASE_URL = "http://127.0.0.1:" + port.port;
  const { args, session } = await run("init", [], brief);
  const file = join(env.XDG_STATE_HOME, "grill-by-jev/sessions", session, "tree.json");
  await run("add", args, { nodes: [{ id: "scope", title: "范围", question: "导出全部吗？", recommendation: "导出全部" }] });
  await run("next", args);
  await run("answer", args, { reply: "Q1 当前页", answers: [{ label: "Q1", decision: "只导出当前页", quote: "当前页" }] });
  const veto = await run("close", args);
  const round = await run("next", args);
  assert.equal(veto.reconfirm[0].jev_p_supported, 0.58);
  const count = calls;
  env.TMPDIR = after;
  rmSync(before, { recursive: true });
  assert.deepEqual((await run("status", args)).review, round.review);
  assert.deepEqual((await run("next", args)).review, round.review);
  assert.equal(calls, count);
  assert.ok(existsSync(file));
  await run("answer", args, { reply: round.review.reply });
  const closed = await run("close", args);
  await assert.rejects(run("confirm", args, { reply: "我不确认", quote: "确认" }));
  assert.equal((await run("status", args)).phase, "awaiting_confirmation");
  await run("confirm", args, { reply: closed.confirmation.reply, quote: "确认" });
  assert.ok(!existsSync(file));
  await assert.rejects(run("status", args), /No tree/);
});

test("#10 existing temporary sessions can be resumed with the original id", async t => {
  const { cwd, run } = sandbox(t);
  const id = "1a243778-e99d-49ae-8670-d57a3166bf28";
  const dir = join(cwd, "grill-by-jev-" + id);
  mkdirSync(dir, { mode: 0o700 });
  const old = join(dir, "tree.json");
  const { newTree } = await import("../skills/grill-by-jev/scripts/grill.ts");
  writeFileSync(old, JSON.stringify(newTree(brief.topic, brief.brief)), { mode: 0o600 });
  const args = ["--session", id];
  assert.equal((await run("status", args)).topic, brief.topic);
  assert.ok(existsSync(join(sessionDir(cwd, id), "tree.json")));
  assert.ok(!existsSync(old));
  await run("cancel", args);
});

test("CLI reports invalid flags and stdin without replacing the selected tree", async t => {
  const { run, cwd } = sandbox(t);
  const file = join(cwd, "saved.json");
  const args = ["--file", file];
  await run("init", args, brief);
  const saved = readFileSync(file, "utf8");
  for (const [command, flags, problem] of [
    ["init", ["--force"], /--force requires/],
    ["add", [...args, "--force"], /--force requires/],
    ["models", args, /no arguments/],
    ["status", ["--session"], /exactly one/],
    ["doctor", ["--model", "--file"], /--model/],
    ["init", ["--model", "jev", "--model", "gemini"], /--model/],
    ["unknown", args, /Unknown command/],
    ["add", ["--bad"], /Unknown argument/],
  ] as const) await assert.rejects(run(command, [...flags]), problem);
  for (const input of ["[1]", "null", "{bad"]) await assert.rejects(run("add", args, input), /JSON object/);
  for (const input of ["", { topic: "empty", brief: " " }]) {
    await assert.rejects(run("init", [...args, "--force"], input), /init expects/);
  }
  assert.equal(readFileSync(file, "utf8"), saved);
  await run("init", [...args, "--force"], { ...brief, topic: "替换" });
  assert.equal((await run("status", args)).topic, "替换");
});

test("CLI given, revise, drop and export keep user scope and remove obsolete questions", async t => {
  const { run, env } = sandbox(t);
  delete env.TYPESAFE_API_KEY;
  delete env.TYPESAFE_BASE_URL;
  env.HTTPS_PROXY = "http://127.0.0.1:1";
  const { args } = await run("init", [], brief);
  delete env.HTTPS_PROXY;
  await run("given", args, { givens: [{ title: "格式", decision: "CSV", quote: "CSV" }] });
  const item = { title: "日期", question: "按日？", recommendation: "按日" };
  await run("add", args, { nodes: [{ ...item, id: "sort" }, { ...item, id: "layout" }] });
  await run("revise", args, { id: "sort", title: "顺序", question: "如何排序？",
    options: { a: "升序", b: "降序" }, recommendation: "b", preference: true, reason: "先看最新记录" });
  await run("drop", args, { ids: ["layout"], reason: "纯文本不需要布局" });
  const round = await run("next", args);
  assert.equal(round.ask[0].recommendation, "降序");
  assert.equal(round.jev.ok, false);
  await run("answer", args, { reply: "Q1 a", answers: [{ id: "sort", option: "a", quote: "Q1 a" }] });
  const md = (await run("export", args)).decisions_markdown;
  assert.match(md, /升序/);
  assert.match(md, /CSV/);
  assert.match(md, /纯文本不需要布局/);
  const result = await run("close", args);
  assert.equal(result.confirmation.decisions_markdown, md);
  await run("cancel", args);
});

test("#10 a linked legacy session is never migrated or deleted", async t => {
  const { cwd, run } = sandbox(t);
  const id = "4a243778-e99d-49ae-8670-d57a3166bf28";
  const folder = join(cwd, "grill-by-jev-" + id);
  mkdirSync(folder);
  const target = join(cwd, "keep");
  writeFileSync(target, "unrelated");
  symlinkSync(target, join(folder, "tree.json"));
  await assert.rejects(run("cancel", ["--session", id]), /linked/);
  assert.equal(readFileSync(target, "utf8"), "unrelated");
  assert.ok(!existsSync(sessionDir(cwd, id)));
});

test("#10 a pre-upgrade final list keeps its identity between status, close and confirm without rescoring", async t => {
  const { cwd, env, run } = sandbox(t);
  delete env.TYPESAFE_API_KEY;
  delete env.TYPESAFE_BASE_URL;
  const { newTree } = await import("../skills/grill-by-jev/scripts/grill.ts");
  const id = "4a243778-e99d-49ae-8670-d57a3166bf28";
  const dir = join(cwd, "grill-by-jev-" + id);
  mkdirSync(dir);
  const state = newTree("旧话题", "继续");
  state.phase = "awaiting_confirmation";
  writeFileSync(join(dir, "tree.json"), JSON.stringify(state));
  const args = ["--session", id];
  const reply = (await run("status", args)).confirmation.reply;
  assert.equal((await run("status", args)).confirmation.reply, reply);
  assert.equal((await run("close", args)).confirmation.reply, reply);
  assert.equal((await run("confirm", args, { reply, quote: "确认" })).confirmed, true);
  assert.ok(!existsSync(sessionDir(cwd, id)));
});
