import assert from "node:assert/strict";
import { test } from "node:test";
import { realJudge, selectDecision } from "../skills/grill-by-jev/scripts/decision.ts";

// Transport tests never contact a live service or use the developer's tokens.
function transport(t, respond) {
  const env = process.env;
  process.env = { TYPESAFE_API_KEY: "test", GEMINI_API_KEY: "google", OPENAI_API_KEY: "openai" };
  t.after(() => { process.env = env; });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body), headers: new Headers(options.headers),
      signal: options.signal, redirect: options.redirect });
    return respond(calls.length);
  });
  return calls;
}

const req = { state: "只是测试", questions: { result: { instructions: "用户是否同意？" } } };
const direct = provider => realJudge({ provider, model: "test-model" });
const ok = () => Response.json({ answers: { result: { type: "noul", noul: 0.85 } },
  usage: { input_tokens: 100, output_tokens: 2 } });

test("provider aliases and explicit versions select one stable model", t => {
  transport(t, () => assert.fail("selection must not use the network"));
  assert.deepEqual(selectDecision("jev-2026"), { provider: "typesafe", model: "jev-2026" });
  assert.deepEqual(selectDecision("gpt-example"), { provider: "openai", model: "gpt-example" });
  assert.equal(selectDecision("decision2").model, "gemini-decision-2");
  assert.equal(selectDecision("magpie:google/example").model, "google/example");
  for (const model of ["vendor//bad", "openai:bad option", "typesafe:../escape"]) assert.throws(() => selectDecision(model));
});

test("direct providers retain text prompts, model names, credentials and the two token usage formats", async t => {
  let response;
  const calls = transport(t, () => Response.json(response));
  response = { answers: [{ name: "q0", type: "predicate", probability: 0.25 }],
    usage: { total_input_tokens: 20, total_output_tokens: 1 } };
  const openai = await (await direct("openai")).evaluate(req);
  assert.deepEqual(openai.usage, { input_tokens: 20, output_tokens: 1 });
  assert.equal(openai.model, "test-model");
  assert.equal(calls[0].url, "https://api.openai.com/v1/decisions");
  assert.equal(calls[0].headers.get("authorization"), "Bearer openai");
  assert.equal(calls[0].body.input, req.state);
  assert.equal(calls[0].body.questions[0].instructions, req.questions.result.instructions);
  response = { answers: { q0: { type: "noul", noul: 0 } }, model: "served", usage: { input_tokens: 6, output_tokens: 1 } };
  const gemini = await (await direct("gemini")).evaluate(req);
  assert.equal(gemini.answers.result.noul, 0);
  assert.deepEqual(gemini.usage, { input_tokens: 6, output_tokens: 1 });
  assert.equal(gemini.model, "served");
  assert.equal(calls[1].url, "https://generativelanguage.googleapis.com/v1beta/decisions");
  assert.equal(calls[1].headers.get("x-goog-api-key"), "google");
  assert.equal(calls[1].headers.get("authorization"), null);
  assert.ok(calls.every(c => c.redirect === "error"));
});

test("direct calls reject insecure or credential-bearing native service URLs before transmission", async t => {
  const calls = transport(t, ok);
  for (const url of ["http://example.org", "https://user@localhost", "https://localhost?secret=1",
    "https://:secret@localhost", "https://example.org#fragment"]) {
    process.env.OPENAI_BASE_URL = url;
    await assert.rejects(direct("openai"), /HTTPS/);
  }
  assert.equal(calls.length, 0);
});

test("malformed, missing, misnamed and nonnumeric provider responses are never votes", async t => {
  let output;
  transport(t, () => output);
  for (const provider of ["typesafe", "openai", "gemini"]) {
    const judge = await direct(provider);
    output = new Response("partial private text");
    await assert.rejects(judge.evaluate(req), /JSON/);
    for (const answers of [undefined, [], [{ name: "unknown", type: "predicate" }],
      { result: { type: "refusal" }, q0: { type: "refusal" } }]) {
      output = Response.json({ answers });
      await assert.rejects(judge.evaluate(req), /评分|答案/);
    }
  }
});

test("System One retries a transient HTTP error once with the same deadline, original payload and no redirect", async t => {
  const calls = transport(t, n => n === 1 ? new Response("busy", { status: 503 }) : ok());
  const result = await (await direct("typesafe")).evaluate(req);
  assert.equal(result.answers.result.noul, 0.85);
  assert.deepEqual(result.usage, { input_tokens: 100, output_tokens: 2 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].signal, calls[1].signal);
  assert.equal(calls[0].url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(calls[0].headers.get("authorization"), "Bearer test");
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.equal(calls[0].body.state, req.state);
});

test("System One limits retries on connection and service failures and keeps private messages out of errors", async t => {
  const calls = transport(t, n => {
    if (n <= 2) throw new Error("private credentials");
    return new Response("private text", { status: 500, headers: { "retry-after": "0" } });
  });
  const judge = await direct("typesafe");
  await assert.rejects(judge.evaluate(req), e => /连接失败/.test(e.message) && !e.message.includes("private"));
  await assert.rejects(judge.evaluate(req), e => /500/.test(e.message) && !e.message.includes("private"));
  assert.equal(calls.length, 4);
});

test("System One rejects excessive aggregate budgets even when each individual question fits", async t => {
  const calls = transport(t, ok);
  const judge = await direct("typesafe");
  const question = { instructions: "x".repeat(90000) };
  await assert.rejects(judge.evaluate({ state: "", questions: { a: question, b: question, c: question } }), /上下文限制/);
  assert.equal(calls.length, 0);
});
