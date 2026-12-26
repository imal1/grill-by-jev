import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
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

export async function realJudge(choice: Decision): Promise<Judge> {
  const { provider, model } = validate(choice);
  const local = provider === "magpie";
  // This process only serves one invocation. Keep loopback traffic out of Node's environment proxy.
  if (local) process.env.no_proxy = "127.0.0.1";
  let jevwire: typeof import("@brainwires/jevwire");
  try { jevwire = await import("@brainwires/jevwire"); }
  catch { throw new Error(`jevwire is not installed. Run: npm install --prefix "${skillDir}"`); }
  const number = (name: string): number | undefined => {
    const value = Number(process.env[name]);
    return process.env[name] !== undefined && Number.isFinite(value) ? value : undefined;
  };
  const thresholds = jevwire.resolveThresholds(jevwire.DEFAULT_THRESHOLDS, {
    auto: number("JEV_AUTO_THRESHOLD"), review: number("JEV_REVIEW_THRESHOLD"),
  });
  if (provider === "gemini" || provider === "openai") return { thresholds, evaluate: nativeJudge(choice) };

  const client = new jevwire.JevDecisionModel({
    apiKey: local ? "proxy-injected" : process.env.TYPESAFE_API_KEY || "proxy-injected",
    model, baseUrl: local ? gateway() : process.env.TYPESAFE_BASE_URL,
    fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
    timeoutMs: 20_000, maxRetries: 1,
  });
  return { thresholds, async evaluate(request) {
    try {
      const portable = local && !/^(typesafe\/)?jev-/.test(model);
      const items = portable ? portableQuestions(request.questions) : undefined;
      const questions = items ? Object.fromEntries(items.map(({ name, instructions }) =>
        [name, { type: "noul", instructions }])) : request.questions;
      const result = await client.evaluate({ state: request.state, questions } as never);
      const answers = Object.entries(request.questions).map(([id], i) => {
        const answer = result.answers[items?.[i]?.name ?? id];
        checkScore(answer?.type === "noul" ? answer.noul : undefined);
        return [id, answer];
      });
      return { ...result, answers: Object.fromEntries(answers) };
    } catch (error) {
      if (local && error instanceof jevwire.JevError && error.status) {
        throw new Error("Magpie 决策请求失败，HTTP " + error.status + "。请检查网关是否已启用 " + model + "。");
      }
      throw error;
    }
  } };
}
