import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const cli = join(import.meta.dirname, "grill.ts");
const brief = { topic: "账单导出", brief: "给账单列表加个 CSV 导出。" };

function sandbox(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "grill cli "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { TMPDIR: cwd, TMP: cwd, TEMP: cwd, TYPESAFE_API_KEY: "offline-test",
    TYPESAFE_BASE_URL: "http://127.0.0.1:1" };
  function run(command: string, args: string[] = [], input: unknown = {}) {
    return new Promise<Record<string, any>>((done, reject) => {
      const proc = execFile(process.execPath, [cli, command, ...args], { cwd, env, timeout: 10000 },
        (error, stdout, stderr) => {
          if (error) return reject(new Error(stderr || error.message));
          try { done(JSON.parse(stdout)); } catch (e) { reject(e); }
        });
      proc.stdin!.end(JSON.stringify(input));
    });
  }
  return { cwd, env, run };
}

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
    const path = join(cwd, "grill-by-jev-" + first.session);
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
  const dir = join(cwd, "grill-by-jev-" + session);
  writeFileSync(join(dir, "keep"), "unrelated");
  await run("cancel", args);
  assert.equal(readFileSync(join(dir, "keep"), "utf8"), "unrelated");
  const target = join(cwd, "unrelated.json");
  writeFileSync(target, "untouched");
  symlinkSync(target, join(dir, "tree.json"));
  await assert.rejects(run("cancel", args), /linked/);
  assert.equal(readFileSync(target, "utf8"), "untouched");
});

test("a full CLI interview uses the real jevwire adapter against loopback, confirms and removes only its own tree", async (t) => {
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
  assert.ok(!existsSync(join(cwd, "grill-by-jev-" + session)));
  assert.ok(!existsSync(join(cwd, ".grill")));
  assert.ok(requests.length >= 3 && requests.every((url) => url === "/v1/systemone"));
});
