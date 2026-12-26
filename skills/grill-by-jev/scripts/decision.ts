import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Judge } from "./grill.ts";

const skillDir = resolve(import.meta.dirname, "..");
const config = process.env.XDG_CONFIG_HOME;
const magpie = resolve(config && isAbsolute(config) ? config : resolve(homedir(), ".config"), "magpie");

export type Decision = { provider: "magpie" | "typesafe" | "gemini" | "openai"; model: string };
type Request = Parameters<Judge["evaluate"]>[0];

function managed() {
  try { return realpathSync(resolve(magpie, "library/skills/grill-by-jev")) === skillDir; }
  catch { return false; }
}

function validate({ provider, model }: Decision): Decision {
  if (!["magpie", "typesafe", "gemini", "openai"].includes(provider) ||
      typeof model !== "string" || !/^[\w][-.\w/@:+]*$/.test(model) || model.includes("//")) {
    throw new Error("无效的决策模型。运行 grill.ts models 查看格式。");
  }
  return { provider, model };
}

// Resolve once at init. Only provider and model go into the tree, never keys or URLs.
export function selectDecision(value = process.env.GRILL_DECISION_MODEL): Decision {
  const local = managed();
  const directJev = process.env.TYPESAFE_API_KEY || process.env.TYPESAFE_BASE_URL || !local;
  if (!value) {
    const model = process.env.GRILL_JEV_MODEL;
    return validate(directJev ? { provider: "typesafe", model: model || "jev-latest" }
      : { provider: "magpie", model: model || "typesafe/jev-latest" });
  }
  const spec = value.trim();
  const explicit = /^(magpie|typesafe|gemini|openai):(.+)$/.exec(spec);
  if (explicit) return validate({ provider: explicit[1] as Decision["provider"], model: explicit[2]! });
  if (spec.includes("/")) return validate({ provider: "magpie", model: spec });
  if (spec === "jev" || spec.startsWith("jev-")) {
    const model = spec === "jev" ? "jev-latest" : spec;
    return validate(directJev ? { provider: "typesafe", model } : { provider: "magpie", model: "typesafe/" + model });
  }
  if (spec === "gemini" || spec === "decision2" || spec.startsWith("gemini-decision-")) {
    const model = spec.startsWith("gemini-decision-") ? spec : "gemini-decision-2";
    return validate(local ? { provider: "magpie", model: "google/" + model } : { provider: "gemini", model });
  }
  if (spec.startsWith("gpt-")) return validate({ provider: "openai", model: spec });
  throw new Error("无法识别决策模型。运行 grill.ts models 查看支持的名称，或使用 Magpie 的 服务商/模型。");
}

export function modelInfo() {
  return {
    default: selectDecision(), managedByMagpie: managed(),
    jev: selectDecision("jev"), gemini: selectDecision("gemini"),
    examples: ["google/gemini-decision-2", "typesafe/jev-latest", "gemini:gemini-decision-2",
      "openai:gpt-6-luna", "typesafe:jev-latest"],
    usage: "doctor --model <名称> 验证，init --model <名称> 仅本次使用。示例不表示已开通。",
  };
}

function gateway() {
  // Never read provider credentials or allow a gateway file to redirect an interview off-machine.
  try {
    const { addr } = JSON.parse(readFileSync(resolve(magpie, "gateway.json"), "utf8"));
    const port = typeof addr === "string" && /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(addr)?.[1];
    if (port && Number(port) <= 65535) return "http://127.0.0.1:" + port;
  } catch { /* No active gateway. */ }
  throw new Error("Magpie 本机网关未就绪，请检查 Magpie 是否正在运行。");
}

function checkScore(score: unknown): number {
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
    throw new Error("决策模型缺少有效的概率评分。");
  }
  return score;
}

// Gemini accepts text criteria, while JEV also accepts objects. Carry every rule
// in the instructions and use short wire names even for long decision tree IDs.
function portableQuestions(questions: Request["questions"]) {
  return Object.values(questions).map((value, i) => {
    const q = value as { instructions: string; criteria?: unknown };
    const instructions = q.instructions + (q.criteria ? "\nYes/no criteria: " + JSON.stringify(q.criteria) : "");
    return { name: "q" + i, instructions };
  });
}

function nativeJudge({ provider, model }: Decision): Judge["evaluate"] {
  const google = provider === "gemini";
  const key = google ? process.env.GEMINI_API_KEY : process.env.OPENAI_API_KEY;
  if (!key) throw new Error("直连决策模型需要 " + (google ? "GEMINI_API_KEY" : "OPENAI_API_KEY"));
  const base = google ? process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta"
    : process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
  const url = new URL(base.replace(/\/+$/, "") + "/decisions");
  const loopback = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((!loopback && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    throw new Error("决策服务地址应使用 HTTPS 或本机回环地址，且不得包含凭据或查询参数。");
  }
  const headers = new Headers({ "content-type": "application/json" });
  headers.set(google ? "x-goog-api-key" : "authorization", google ? key : "Bearer " + key);

  return async ({ state, questions }: Request) => {
    const started = Date.now();
    const ids = Object.keys(questions);
    const items = portableQuestions(questions);
    const input = typeof state === "string" ? state : JSON.stringify(state);
    const wire = google
      ? Object.fromEntries(items.map(({ name, instructions }) => [name, { type: "noul", instructions }]))
      : items.map((q) => ({ type: "predicate", ...q }));
    const response = await fetch(url, { method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({ model, input, questions: wire }) });
    if (!response.ok) throw new Error(provider + " 决策请求失败，HTTP " + response.status);
    const raw = await response.json().catch(() => { throw new Error("决策模型未返回 JSON。"); });
    const answers: Record<string, { type: string; noul: number }> = {};
    if (google) {
      for (const [i, id] of ids.entries()) {
        const item = raw?.answers?.["q" + i];
        answers[id] = { type: "noul", noul: checkScore(item?.type === "noul" ? item.noul : undefined) };
      }
    } else {
      if (!Array.isArray(raw?.answers) || raw.answers.length !== ids.length) throw new Error("决策模型返回的答案数量不符。");
      for (const answer of raw.answers) {
        const index = items.findIndex((q) => q.name === answer?.name);
        const id = ids[index];
        if (!id || answers[id] || answer.type !== "predicate") throw new Error("决策模型拒答或返回了不匹配的答案。");
        answers[id] = { type: "noul", noul: checkScore(answer.probability) };
      }
    }
    return { model: typeof raw.model === "string" && raw.model ? raw.model : model, answers,
      usage: { input_tokens: raw.usage?.total_input_tokens ?? raw.usage?.input_tokens,
        output_tokens: raw.usage?.total_output_tokens ?? raw.usage?.output_tokens },
      latency_ms: Date.now() - started };
  };
}

// Skills installers copy the folder as-is. Keep the System One transport usable
// without a package manager, including its 64k total and 32k per-question checks.
function checkBudget(state: unknown, questions: Request["questions"]) {
  const tokens = (value: unknown) => Math.ceil((typeof value === "string" ? value : JSON.stringify(value) ?? "").length / 3.5);
  const shared = tokens(state);
  let total = shared;
  for (const q of Object.values(questions)) {
    const { instructions, criteria } = q as { instructions: string; criteria?: unknown };
    const cost = tokens(instructions) + tokens(criteria) + 8;
    total += cost;
    if (shared + cost > 32_000 || total > 64_000) throw new Error("决策请求超出 System One 的上下文限制。");
  }
}

// Retry one transient failure within one shared deadline. Do not retry client
// errors, follow redirects or include service response bodies in interview logs.
async function systemOne(url: string, key: string, body: string, service: string) {
  const signal = AbortSignal.timeout(20_000);
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { method: "POST", signal, redirect: "error", body,
        headers: { "content-type": "application/json", authorization: "Bearer " + key } });
    } catch {
      if (attempt || signal.aborted) throw new Error(service + " 决策服务连接失败。");
      await delay(500, undefined, { signal });
      continue;
    }
    if (response.ok) return response.json().catch(() => { throw new Error(service + " 未返回 JSON。"); });
    await response.body?.cancel();
    if (attempt || (response.status !== 429 && response.status < 500)) {
      throw new Error(service + " 决策请求失败，HTTP " + response.status);
    }
    const retry = response.headers.get("retry-after");
    const ms = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : 500;
    await delay(Math.min(ms, 10_000), undefined, { signal });
  }
}

export async function realJudge(choice: Decision): Promise<Judge> {
  const { provider, model } = validate(choice);
  const threshold = (name: string, fallback: number) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) ? value : fallback;
  };
  const thresholds = { auto: threshold("JEV_AUTO_THRESHOLD", 0.85), review: threshold("JEV_REVIEW_THRESHOLD", 0.6) };
  if (provider === "gemini" || provider === "openai") return { thresholds, evaluate: nativeJudge(choice) };

  const local = provider === "magpie";
  if (local) process.env.no_proxy = "127.0.0.1";
  if (!local && !process.env.TYPESAFE_API_KEY && !process.env.TYPESAFE_BASE_URL) {
    throw new Error("直连 JEV 需要 TYPESAFE_API_KEY。使用 Magpie 时请指定 typesafe/jev-latest。");
  }
  const base = local ? gateway() : process.env.TYPESAFE_BASE_URL || "https://api.typesafe.ai";
  const key = local ? "proxy-injected" : process.env.TYPESAFE_API_KEY || "proxy-injected";
  const url = base.replace(/\/+$/, "") + "/v1/systemone";
  const portable = local && !/^(typesafe\/)?jev-/.test(model);
  return { thresholds, async evaluate(request) {
    const started = Date.now();
    const items = portable ? portableQuestions(request.questions) : undefined;
    const questions = items ? Object.fromEntries(items.map(({ name, instructions }) =>
      [name, { type: "noul", instructions }])) : request.questions;
    checkBudget(request.state, questions);
    const raw = await systemOne(url, key, JSON.stringify({ model, state: request.state, questions }),
      local ? "Magpie" : "TypeSafe");
    const answers = Object.keys(request.questions).map((id, i) => {
      const answer = raw?.answers?.[items?.[i]?.name ?? id];
      return [id, { type: "noul", noul: checkScore(answer?.type === "noul" ? answer.noul : undefined) }];
    });
    return { model: typeof raw.model === "string" && raw.model ? raw.model : model,
      answers: Object.fromEntries(answers), latency_ms: Date.now() - started,
      usage: { input_tokens: raw.usage?.input_tokens ?? 0, output_tokens: raw.usage?.output_tokens ?? 0 } };
  } };
}
