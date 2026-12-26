#!/usr/bin/env node
/**
 * grill.ts — keeps the design tree of a grill-by-jev session.
 *
 * The interviewing LLM never decides on its own which questions to ask. It
 * hands decision points to this script; the script computes the frontier from
 * the dependencies, asks the selected decision model which recommended answers can
 * be adopted without bothering the user, and hands back what to ask. Only this
 * script writes the "auto" status, and only after a model result.
 *
 * Usage: node grill.ts init < payload.json, then <command> --session <returned id>.
 * An explicit --file opts into a persistent tree instead.
 * Every command prints one JSON object on stdout. Errors go to stderr, exit 1.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { isatty } from "node:tty";
import { fileURLToPath } from "node:url";
import { modelInfo, realJudge, selectDecision, type Decision } from "./decision.ts";

// ---------------------------------------------------------------- types

export type Status = "open" | "asked" | "user" | "auto" | "dropped";

export interface Triage {
  implied: number;
  low_stakes: number;
  protected: number;
  basis: "implied" | "low_stakes" | null;
  reason: string;
  model: string;
}

export interface TreeNode {
  id: string;
  title: string;
  question: string;
  recommendation: string;
  depends_on: string[];
  status: Status;
  /** How it was shown to the user: Q3 for a question, D2 for an adopted answer. */
  label?: string;
  round?: number;
  decision?: string;
  /** Verbatim excerpt of the user's reply that settles this node. */
  quote?: string;
  /** Index into `statements` of the reply the quote comes from. */
  reply_index?: number;
  triage?: Triage;
  /** Bumped whenever the decision changes, so stale checks are redone. */
  rev: number;
  checked_rev?: number;
  support?: { p: number; rev: number };
  reconfirm?: boolean;
  reconfirmed?: boolean;
  /** Something the user stated unprompted, recorded straight from their words. */
  given?: boolean;
  history: { at: string; event: string; detail?: string }[];
}

export interface Conflict {
  id: string;
  label: string;
  a: string;
  b: string;
  p: number;
  key: string;
  status: "open" | "resolved";
  resolution?: string;
  quote?: string;
  reply_index?: number;
}

export interface Statement {
  at: string;
  kind: "brief" | "reply" | "confirmation";
  text: string;
}

export interface Tree {
  version: 1;
  decision?: Decision;
  topic: string;
  phase: "grilling" | "awaiting_confirmation" | "confirmed";
  round: number;
  counters: { q: number; d: number; c: number; n: number; g: number };
  statements: Statement[];
  nodes: Record<string, TreeNode>;
  conflicts: Conflict[];
  end_vetoes: number;
  log: Record<string, unknown>[];
}

export interface Thresholds {
  auto: number;
  review: number;
}

/** Common decision scoring interface for every provider. */
export interface Judge {
  thresholds: Thresholds;
  evaluate(request: { state: unknown; questions: Record<string, unknown> }): Promise<{
    model: string;
    answers: Record<string, { type: string; noul?: number }>;
    usage?: unknown;
    latency_ms?: number;
  }>;
}

export class GrillError extends Error {}

export const MAX_END_VETOES = 2;
const NODES_PER_TRIAGE_REQUEST = 12;
const PAIRS_PER_CONFLICT_REQUEST = 40;

// ---------------------------------------------------------------- tree helpers

const now = (): string => new Date().toISOString();

export function newTree(topic: string, brief: string): Tree {
  return {
    version: 1,
    topic,
    phase: "grilling",
    round: 0,
    counters: { q: 0, d: 0, c: 0, n: 0, g: 0 },
    statements: [{ at: now(), kind: "brief", text: brief }],
    nodes: {},
    conflicts: [],
    end_vetoes: 0,
    log: [],
  };
}

const isSettled = (node: TreeNode): boolean =>
  node.status === "user" || node.status === "auto" || node.status === "dropped";

const isDecided = (node: TreeNode): boolean => node.status === "user" || node.status === "auto";

function note(node: TreeNode, event: string, detail?: string): void {
  node.history.push(detail === undefined ? { at: now(), event } : { at: now(), event, detail });
}

function requireNode(tree: Tree, ref: string): TreeNode {
  const byId = tree.nodes[ref];
  if (byId) return byId;
  const byLabel = Object.values(tree.nodes).find((node) => node.label === ref);
  if (byLabel) return byLabel;
  throw new GrillError(`No decision point with id or label "${ref}".`);
}

function assertNoCycle(tree: Tree): void {
  const state = new Map<string, 1 | 2>();
  const visit = (id: string, path: string[]): void => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) throw new GrillError(`Dependency cycle: ${[...path, id].join(" -> ")}`);
    state.set(id, 1);
    for (const dep of tree.nodes[id]?.depends_on ?? []) visit(dep, [...path, id]);
    state.set(id, 2);
  };
  for (const id of Object.keys(tree.nodes)) visit(id, []);
}

/** Open decision points whose prerequisites are all settled. */
export function frontier(tree: Tree): TreeNode[] {
  return Object.values(tree.nodes).filter(
    (node) =>
      node.status === "open" &&
      node.depends_on.every((dep) => {
        const prerequisite = tree.nodes[dep];
        return prerequisite !== undefined && isSettled(prerequisite);
      }),
  );
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A quote counts only if it appears verbatim in the user's reply. */
export function quoteIsVerbatim(reply: string, quote: string): boolean {
  const needle = squash(quote);
  return needle.length > 0 && squash(reply).includes(needle);
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

// ---------------------------------------------------------------- Jev: triage

/**
 * The adoption rule. A recommended answer is taken without asking only when
 * Jev is confident the question is not a protected one (money, hard
 * constraints, irreversible steps) and is confident that either the user's own
 * words already imply the answer, or the choice is low-risk and easy to change.
 */
export function triageVerdict(
  scores: { implied: number; low_stakes: number; protected: number },
  thresholds: Thresholds,
): { adopt: boolean; basis: Triage["basis"]; reason: string } {
  const values = [scores.implied, scores.low_stakes, scores.protected];
  if (values.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) {
    return { adopt: false, basis: null, reason: "The decision model returned no usable score" };
  }
  if (scores.protected > 1 - thresholds.auto) {
    return { adopt: false, basis: null, reason: "may touch money, a hard constraint or an irreversible step" };
  }
  if (scores.implied >= thresholds.auto) {
    return { adopt: true, basis: "implied", reason: "already implied by the user's own words" };
  }
  if (scores.low_stakes >= thresholds.auto) {
    return { adopt: true, basis: "low_stakes", reason: "low-risk and easy to change later" };
  }
  return { adopt: false, basis: null, reason: "The decision model is not confident enough to adopt the recommendation" };
}

function settledForJev(tree: Tree): { question: string; decision: string; decided_by: string }[] {
  return Object.values(tree.nodes)
    .filter(isDecided)
    .map((node) => ({
      question: node.question,
      decision: node.decision ?? "",
      decided_by: node.status === "user" ? "user" : "adopted default",
    }));
}

function triageQuestions(id: string): Record<string, unknown> {
  const at = `candidates.${id}`;
  return {
    [`${id}__implied`]: {
      type: "noul",
      instructions:
        `Look at \`${at}\`. Have the user's own words in \`user_statements\`, or decisions in \`settled\` ` +
        `that the user made, already answered \`${at}.question\` in favour of \`${at}.recommended_answer\`?`,
      criteria: {
        true: {
          what: "The user stated this answer, or it follows directly from something they stated.",
          not_for:
            "The recommendation is merely sensible, conventional, or compatible with what the user said, " +
            "but the user never addressed the point.",
        },
        false: "The user has not addressed this point; adopting the answer would be a guess about what they want.",
      },
    },
    [`${id}__low_stakes`]: {
      type: "noul",
      instructions:
        `Would adopting \`${at}.recommended_answer\` for \`${at}.question\` without asking the user be ` +
        `both low-risk and cheap to change later?`,
      criteria: {
        true: {
          what:
            "A conventional default, naming, formatting or implementation detail. If it turns out wrong, " +
            "changing it costs little and nothing else has to be redone.",
          not_for:
            "Choices that set the goal, scope, audience, architecture or data model, or that other " +
            "decisions will be built on.",
        },
        false: "A wrong choice here would be costly to undo, or would redirect the rest of the plan.",
      },
    },
    [`${id}__protected`]: {
      type: "noul",
      instructions:
        `Is \`${at}.question\` itself a decision about spending money, about a hard constraint or deadline ` +
        `the user has set, about a legal, security or privacy commitment, or about an action that cannot be undone?`,
      criteria: {
        true: "The question directly decides one of those things.",
        false: {
          what: "The question is about something else.",
          not_for:
            "Questions that merely appear in a plan where money or constraints were mentioned elsewhere " +
            "still count as false here.",
        },
      },
    },
  };
}

async function triageNodes(
  tree: Tree,
  nodes: TreeNode[],
  judge: Judge,
): Promise<Map<string, Triage>> {
  const results = new Map<string, Triage>();
  for (let start = 0; start < nodes.length; start += NODES_PER_TRIAGE_REQUEST) {
    const batch = nodes.slice(start, start + NODES_PER_TRIAGE_REQUEST);
    const candidates: Record<string, unknown> = {};
    let questions: Record<string, unknown> = {};
    for (const node of batch) {
      candidates[node.id] = { question: node.question, recommended_answer: node.recommendation };
      questions = { ...questions, ...triageQuestions(node.id) };
    }
    const state = {
      topic: tree.topic,
      user_statements: tree.statements.map((statement) => statement.text),
      settled: settledForJev(tree),
      candidates,
    };
    const result = await judge.evaluate({ state, questions });
    tree.log.push({
      at: now(),
      op: "triage",
      model: result.model,
      latency_ms: result.latency_ms,
      usage: result.usage,
      answers: result.answers,
    });
    for (const node of batch) {
      const scores = {
        implied: result.answers[`${node.id}__implied`]?.noul ?? Number.NaN,
        low_stakes: result.answers[`${node.id}__low_stakes`]?.noul ?? Number.NaN,
        protected: result.answers[`${node.id}__protected`]?.noul ?? Number.NaN,
      };
      const verdict = triageVerdict(scores, judge.thresholds);
      results.set(node.id, {
        implied: round2(scores.implied),
        low_stakes: round2(scores.low_stakes),
        protected: round2(scores.protected),
        basis: verdict.adopt ? verdict.basis : null,
        reason: verdict.reason,
        model: result.model,
      });
    }
  }
  return results;
}

// ---------------------------------------------------------------- Jev: contradictions

const pairKey = (a: TreeNode, b: TreeNode): string =>
  [`${a.id}@${a.rev}`, `${b.id}@${b.rev}`].sort().join("|");

interface ConflictReport {
  created: Conflict[];
  possible: { a: string; b: string; p: number }[];
}

async function checkContradictions(tree: Tree, judge: Judge): Promise<ConflictReport> {
  const decided = Object.values(tree.nodes).filter(isDecided);
  const targets = decided.filter((node) => node.checked_rev !== node.rev);
  const known = new Set(tree.conflicts.map((conflict) => conflict.key));
  const seen = new Set<string>();
  const pairs: [TreeNode, TreeNode][] = [];
  for (const target of targets) {
    for (const other of decided) {
      if (other.id === target.id) continue;
      const key = pairKey(target, other);
      if (seen.has(key) || known.has(key)) continue;
      seen.add(key);
      pairs.push([target, other]);
    }
  }

  const report: ConflictReport = { created: [], possible: [] };
  const decisions: Record<string, unknown> = {};
  for (const node of decided) decisions[node.id] = { question: node.question, decision: node.decision ?? "" };

  for (let start = 0; start < pairs.length; start += PAIRS_PER_CONFLICT_REQUEST) {
    const batch = pairs.slice(start, start + PAIRS_PER_CONFLICT_REQUEST);
    const questions: Record<string, unknown> = {};
    batch.forEach(([a, b], index) => {
      questions[`pair${index}`] = {
        type: "noul",
        instructions:
          `Do \`decisions.${a.id}.decision\` and \`decisions.${b.id}.decision\` contradict each other, ` +
          `so that the plan cannot honour both at once?`,
        criteria: {
          true: "Carrying out one makes the other impossible or directly violates it.",
          false: {
            what: "Both can hold at the same time.",
            not_for:
              "Decisions about unrelated matters, or ones that only clash under extra assumptions " +
              "nobody stated, still count as false.",
          },
        },
      };
    });
    const result = await judge.evaluate({ state: { topic: tree.topic, decisions }, questions });
    tree.log.push({
      at: now(),
      op: "contradictions",
      model: result.model,
      latency_ms: result.latency_ms,
      usage: result.usage,
      pairs: batch.map(([a, b], index) => ({ a: a.id, b: b.id, p: result.answers[`pair${index}`]?.noul })),
    });
    batch.forEach(([a, b], index) => {
      const p = result.answers[`pair${index}`]?.noul ?? Number.NaN;
      if (Number.isNaN(p)) return;
      if (p >= judge.thresholds.auto) {
        tree.counters.c += 1;
        const conflict: Conflict = {
          id: `c${tree.counters.c}`,
          label: `C${tree.counters.c}`,
          a: a.id,
          b: b.id,
          p: round2(p),
          key: pairKey(a, b),
          status: "open",
        };
        tree.conflicts.push(conflict);
        report.created.push(conflict);
      } else if (p >= judge.thresholds.review) {
        report.possible.push({ a: a.id, b: b.id, p: round2(p) });
      }
    });
  }
  for (const target of targets) target.checked_rev = target.rev;
  return report;
}

function describeConflict(tree: Tree, conflict: Conflict): Record<string, unknown> {
  const side = (id: string): Record<string, unknown> => {
    const node = tree.nodes[id];
    return {
      id,
      label: node?.label,
      title: node?.title,
      decision: node?.decision,
      decided_by: node?.status === "user" ? "user" : node?.triage?.model ?? "jev",
    };
  };
  return { label: conflict.label, jev_p_contradiction: conflict.p, a: side(conflict.a), b: side(conflict.b) };
}

// ---------------------------------------------------------------- Jev: support before ending

async function checkSupport(tree: Tree, judge: Judge): Promise<TreeNode[]> {
  const pending = Object.values(tree.nodes).filter(
    (node) => node.status === "user" && !node.reconfirmed && node.support?.rev !== node.rev,
  );
  for (let start = 0; start < pending.length; start += PAIRS_PER_CONFLICT_REQUEST) {
    const batch = pending.slice(start, start + PAIRS_PER_CONFLICT_REQUEST);
    const items: Record<string, unknown> = {};
    const questions: Record<string, unknown> = {};
    for (const node of batch) {
      const said = tree.statements[node.reply_index ?? -1]?.text ?? node.quote ?? "";
      if (node.given) {
        items[node.id] = { user_statement: said, recorded_decision: node.decision ?? "" };
        questions[node.id] = {
          type: "noul",
          instructions:
            `In \`items.${node.id}\`, does \`user_statement\` itself say what \`recorded_decision\` says, ` +
            `without the record adding anything the user did not say?`,
          criteria: {
            true: "The record restates something the user said.",
            false: "The record goes beyond, or differs from, what the user said.",
          },
        };
        continue;
      }
      items[node.id] = {
        question_label: node.label ?? node.id,
        question_shown: `${node.title}: ${node.question}`,
        recommended_answer_shown: node.recommendation,
        user_reply: said,
        part_of_reply_cited: node.quote ?? "",
        recorded_decision: node.decision ?? "",
      };
      questions[node.id] = {
        type: "noul",
        instructions:
          `The user was shown a numbered list of questions, each with a recommended answer, and told that ` +
          `answering yes to a number accepts that question's recommended answer. In \`items.${node.id}\`, ` +
          `\`part_of_reply_cited\` is the part of \`user_reply\` that is claimed to settle question ` +
          `\`question_label\`. Is \`recorded_decision\` what the user actually decided for that question?`,
        criteria: {
          true: {
            what:
              "The cited part answers the question numbered `question_label` (or accepts all remaining " +
              "questions), and either accepts its recommended answer while the record equals that " +
              "recommendation, or states the recorded decision itself.",
            not_for: "A short answer such as a number followed by yes is a real answer.",
          },
          false: {
            what:
              "The cited part is about a different question or topic, or the record says something the " +
              "user did not say or goes beyond it.",
            examples: [
              "`question_label` is Q6 but the cited part is '4是', which answers question 4, not question 6",
              "the cited part accepts the recommendation but the record states something else",
            ],
          },
        },
      };
    }
    const result = await judge.evaluate({ state: { items }, questions });
    tree.log.push({
      at: now(),
      op: "support",
      model: result.model,
      latency_ms: result.latency_ms,
      usage: result.usage,
      answers: result.answers,
    });
    for (const node of batch) {
      const p = result.answers[node.id]?.noul;
      if (typeof p === "number" && !Number.isNaN(p)) node.support = { p: round2(p), rev: node.rev };
    }
  }
  return Object.values(tree.nodes).filter(
    (node) =>
      node.status === "user" &&
      !node.reconfirmed &&
      node.support !== undefined &&
      node.support.rev === node.rev &&
      node.support.p < judge.thresholds.review,
  );
}

// ---------------------------------------------------------------- commands

type Out = Record<string, unknown>;
type JudgeSource = () => Promise<Judge>;

interface JevNote {
  ok: boolean;
  error?: string;
  notice?: string;
}

const FALLBACK_NOTICE =
  "The decision model is unavailable. Tell the user in one " +
  "line, and ask every question yourself; do not make these judgments in the model's place.";

function jevFailure(tree: Tree, op: string, error: unknown): JevNote {
  const message = error instanceof Error ? error.message : String(error);
  tree.log.push({ at: now(), op, error: message });
  return { ok: false, error: message, notice: FALLBACK_NOTICE };
}

export function cmdAdd(tree: Tree, payload: { nodes?: unknown }): Out {
  if (tree.phase === "confirmed") throw new GrillError("This session is already confirmed.");
  if (!Array.isArray(payload.nodes) || payload.nodes.length === 0) {
    throw new GrillError('add expects {"nodes":[{"id","title","question","recommendation","depends_on"}]}.');
  }
  const added: string[] = [];
  for (const raw of payload.nodes as Record<string, unknown>[]) {
    for (const field of ["title", "question", "recommendation"] as const) {
      if (typeof raw[field] !== "string" || raw[field].trim() === "") {
        throw new GrillError(`Every decision point needs a non-empty "${field}".`);
      }
    }
    let id = typeof raw.id === "string" && raw.id.trim() !== "" ? raw.id.trim() : "";
    if (id === "") {
      do {
        tree.counters.n += 1;
        id = `n${tree.counters.n}`;
      } while (tree.nodes[id]);
    }
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(id) || id.includes("__")) {
      throw new GrillError(`Id "${id}" must be letters, digits, "-" or "_", start with a letter, and not contain "__".`);
    }
    if (tree.nodes[id]) throw new GrillError(`Decision point "${id}" already exists; use revise to change it.`);
    const dependsOn = Array.isArray(raw.depends_on) ? (raw.depends_on as unknown[]).map(String) : [];
    tree.nodes[id] = {
      id,
      title: (raw.title as string).trim(),
      question: (raw.question as string).trim(),
      recommendation: (raw.recommendation as string).trim(),
      depends_on: dependsOn,
      status: "open",
      rev: 0,
      history: [{ at: now(), event: "added" }],
    };
    added.push(id);
  }
  for (const id of added) {
    for (const dep of tree.nodes[id]!.depends_on) {
      if (!tree.nodes[dep]) throw new GrillError(`"${id}" depends on "${dep}", which does not exist.`);
    }
  }
  assertNoCycle(tree);
  if (tree.phase === "awaiting_confirmation") tree.phase = "grilling";
  return { added, open: Object.values(tree.nodes).filter((node) => node.status === "open").length };
}

export function cmdGiven(tree: Tree, payload: { givens?: unknown }): Out {
  if (tree.phase === "confirmed") throw new GrillError("This session is already confirmed.");
  if (!Array.isArray(payload.givens) || payload.givens.length === 0) {
    throw new GrillError('given expects {"givens":[{"title","decision","quote"}]}.');
  }
  const planned: { title: string; decision: string; quote: string; index: number }[] = [];
  for (const raw of payload.givens as Record<string, unknown>[]) {
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const decision = typeof raw.decision === "string" ? raw.decision.trim() : "";
    const quote = typeof raw.quote === "string" ? raw.quote : "";
    if (title === "" || decision === "") throw new GrillError('Every given needs a "title" and a "decision".');
    const index = tree.statements.findIndex((statement) => quoteIsVerbatim(statement.text, quote));
    if (index === -1) {
      throw new GrillError(
        `"${title}": "quote" must be copied word for word from something the user said. Got ${JSON.stringify(quote)}.`,
      );
    }
    planned.push({ title, decision, quote: squash(quote), index });
  }
  const recorded: Out[] = [];
  for (const { title, decision, quote, index } of planned) {
    tree.counters.g += 1;
    const id = `g${tree.counters.g}`;
    tree.nodes[id] = {
      id,
      title,
      question: title,
      recommendation: decision,
      depends_on: [],
      status: "user",
      label: `G${tree.counters.g}`,
      round: tree.round,
      decision,
      quote,
      reply_index: index,
      rev: 1,
      given: true,
      history: [{ at: now(), event: "stated by user", detail: decision }],
    };
    recorded.push({ label: `G${tree.counters.g}`, id, decision });
  }
  if (tree.phase === "awaiting_confirmation") tree.phase = "grilling";
  return { recorded };
}

export function cmdRevise(tree: Tree, payload: Record<string, unknown>): Out {
  const node = requireNode(tree, String(payload.id ?? ""));
  if (isDecided(node)) {
    throw new GrillError(`"${node.id}" is already decided. Only the user can change it: record that with answer/overturn.`);
  }
  for (const field of ["title", "question", "recommendation"] as const) {
    const value = payload[field];
    if (typeof value === "string" && value.trim() !== "") node[field] = value.trim();
  }
  if (Array.isArray(payload.depends_on)) {
    node.depends_on = (payload.depends_on as unknown[]).map(String);
    for (const dep of node.depends_on) {
      if (!tree.nodes[dep]) throw new GrillError(`"${node.id}" depends on "${dep}", which does not exist.`);
    }
    assertNoCycle(tree);
  }
  node.status = "open";
  delete node.label;
  delete node.triage;
  note(node, "revised", typeof payload.reason === "string" ? payload.reason : undefined);
  return { revised: node.id };
}

export function cmdDrop(tree: Tree, payload: Record<string, unknown>): Out {
  const ids = Array.isArray(payload.ids) ? (payload.ids as unknown[]).map(String) : [];
  const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
  if (ids.length === 0 || reason === "") throw new GrillError('drop expects {"ids":[...],"reason":"..."}.');
  const dropped: string[] = [];
  for (const ref of ids) {
    const node = requireNode(tree, ref);
    if (isDecided(node)) throw new GrillError(`"${node.id}" is already decided and cannot be dropped.`);
    node.status = "dropped";
    note(node, "dropped", reason);
    dropped.push(node.id);
  }
  return { dropped };
}

export async function cmdNext(tree: Tree, getJudge: JudgeSource): Promise<Out> {
  if (tree.phase === "confirmed") throw new GrillError("This session is already confirmed.");
  const carried = Object.values(tree.nodes).filter((node) => node.status === "asked");
  const asked: TreeNode[] = [];
  const adopted: TreeNode[] = [];
  let jev: JevNote = { ok: true };
  let judge: Judge | undefined;

  for (let fresh = frontier(tree); fresh.length > 0; fresh = frontier(tree)) {
    let verdicts = new Map<string, Triage>();
    if (jev.ok) {
      try {
        judge ??= await getJudge();
        verdicts = await triageNodes(tree, fresh, judge);
      } catch (error) {
        jev = jevFailure(tree, "triage", error);
      }
    }
    for (const node of fresh) {
      const triage = verdicts.get(node.id);
      if (triage) node.triage = triage;
      if (triage?.basis) {
        tree.counters.d += 1;
        node.status = "auto";
        node.label = `D${tree.counters.d}`;
        node.decision = node.recommendation;
        node.rev += 1;
        note(node, "adopted by decision model", `${triage.basis} (${triage.model})`);
        adopted.push(node);
      } else {
        tree.counters.q += 1;
        node.status = "asked";
        node.label = `Q${tree.counters.q}`;
        note(node, "asked");
        asked.push(node);
      }
    }
  }

  let possible: ConflictReport["possible"] = [];
  if (jev.ok && Object.values(tree.nodes).some((node) => isDecided(node) && node.checked_rev !== node.rev)) {
    try {
      judge ??= await getJudge();
      possible = (await checkContradictions(tree, judge)).possible;
    } catch (error) {
      jev = jevFailure(tree, "contradictions", error);
    }
  }

  const openConflicts = tree.conflicts.filter((conflict) => conflict.status === "open");
  if (asked.length > 0 || adopted.length > 0) {
    tree.round += 1;
    for (const node of [...asked, ...adopted]) node.round = tree.round;
  }
  const waiting = Object.values(tree.nodes).filter((node) => node.status === "open");
  const toAsk = [...carried, ...asked];
  const done = toAsk.length === 0 && openConflicts.length === 0 && waiting.length === 0;
  if (!done && tree.phase === "awaiting_confirmation") tree.phase = "grilling";

  return {
    round: tree.round,
    ask: toAsk.map((node) => ({
      label: node.label,
      id: node.id,
      title: node.title,
      question: node.question,
      recommendation: node.recommendation,
      ...(node.reconfirm ? { reconfirm: true } : {}),
      ...(node.triage ? { jev: node.triage } : {}),
    })),
    adopted: adopted.map((node) => ({
      label: node.label,
      id: node.id,
      title: node.title,
      decision: node.decision,
      basis: node.triage?.basis,
      jev: node.triage,
    })),
    conflicts: openConflicts.map((conflict) => describeConflict(tree, conflict)),
    possible_tensions: possible,
    waiting_on_prerequisites: waiting.map((node) => node.id),
    frontier_empty: done,
    jev,
    next_step: done
      ? "Nothing left to ask. Run `close`."
      : "Show `ask`, `adopted` and `conflicts` to the user exactly as the skill describes, then wait for their reply.",
  };
}

interface AnswerItem {
  label?: string;
  id?: string;
  accept?: boolean;
  decision?: string;
  resolution?: string;
  quote?: string;
}

export async function cmdAnswer(
  tree: Tree,
  payload: { reply?: unknown; answers?: unknown; overturn?: unknown; conflicts?: unknown },
  getJudge: JudgeSource,
): Promise<Out> {
  if (tree.phase === "confirmed") throw new GrillError("This session is already confirmed.");
  const reply = typeof payload.reply === "string" ? payload.reply : "";
  if (reply.trim() === "") throw new GrillError('answer needs "reply": the user\'s message, word for word.');
  const answers = (Array.isArray(payload.answers) ? payload.answers : []) as AnswerItem[];
  const overturn = (Array.isArray(payload.overturn) ? payload.overturn : []) as AnswerItem[];
  const resolutions = (Array.isArray(payload.conflicts) ? payload.conflicts : []) as AnswerItem[];
  if (answers.length + overturn.length + resolutions.length === 0) {
    throw new GrillError("answer needs at least one entry in answers, overturn or conflicts.");
  }

  // Validate everything before touching the tree, so a bad entry records nothing.
  const quoteOf = (item: AnswerItem, what: string): string => {
    const quote = typeof item.quote === "string" ? item.quote : "";
    if (!quoteIsVerbatim(reply, quote)) {
      throw new GrillError(
        `${what}: "quote" must be copied word for word from the user's reply. Got ${JSON.stringify(quote)}.`,
      );
    }
    return squash(quote);
  };
  const decisionOf = (item: AnswerItem, node: TreeNode, what: string): string => {
    if (item.accept === true) return node.recommendation;
    if (typeof item.decision === "string" && item.decision.trim() !== "") return item.decision.trim();
    throw new GrillError(`${what}: give either "accept": true or a "decision".`);
  };

  const planned: { node: TreeNode; decision: string; quote: string; overturned: boolean }[] = [];
  for (const item of answers) {
    const ref = String(item.label ?? item.id ?? "");
    const node = requireNode(tree, ref);
    if (node.status !== "asked") {
      throw new GrillError(`${ref} was not asked this round (status: ${node.status}). To change a settled one, use overturn.`);
    }
    const quote = quoteOf(item, ref);
    // "11是" must not be filed under Q1: a quote that opens with the number of
    // another question on the table belongs to that question.
    const leading = /^[Qq]?\s*(\d+)/.exec(quote)?.[1];
    if (leading !== undefined && node.label !== `Q${Number(leading)}`) {
      const other = Object.values(tree.nodes).find(
        (entry) => entry.status === "asked" && entry.label === `Q${Number(leading)}`,
      );
      if (other) {
        throw new GrillError(`${ref}: the quote ${JSON.stringify(quote)} answers ${other.label}, not ${node.label}.`);
      }
    }
    planned.push({ node, decision: decisionOf(item, node, ref), quote, overturned: false });
  }
  for (const item of overturn) {
    const ref = String(item.label ?? item.id ?? "");
    const node = requireNode(tree, ref);
    if (!isDecided(node)) throw new GrillError(`${ref} is not settled yet, so there is nothing to overturn.`);
    if (typeof item.decision !== "string" || item.decision.trim() === "") {
      throw new GrillError(`${ref}: overturn needs the new "decision".`);
    }
    planned.push({ node, decision: item.decision.trim(), quote: quoteOf(item, ref), overturned: true });
  }
  const plannedResolutions: { conflict: Conflict; resolution: string; quote: string }[] = [];
  for (const item of resolutions) {
    const ref = String(item.label ?? item.id ?? "");
    const conflict = tree.conflicts.find((entry) => entry.label === ref || entry.id === ref);
    if (!conflict) throw new GrillError(`No conflict "${ref}".`);
    if (typeof item.resolution !== "string" || item.resolution.trim() === "") {
      throw new GrillError(`${ref}: give the "resolution" the user chose.`);
    }
    plannedResolutions.push({ conflict, resolution: item.resolution.trim(), quote: quoteOf(item, ref) });
  }

  tree.statements.push({ at: now(), kind: "reply", text: reply });
  const replyIndex = tree.statements.length - 1;
  const recorded: Out[] = [];
  const revisit = new Set<string>();
  for (const { node, decision, quote, overturned } of planned) {
    const previous = node.status === "auto" ? node.triage?.model ?? "jev" : node.status === "user" ? "user" : undefined;
    const changed = node.decision !== decision;
    node.status = "user";
    node.decision = decision;
    node.quote = quote;
    node.reply_index = replyIndex;
    if (changed) node.rev += 1;
    if (node.reconfirm) {
      node.reconfirmed = true;
      delete node.reconfirm;
    }
    note(node, overturned ? "overturned by user" : "answered by user", decision);
    recorded.push({ label: node.label, id: node.id, decision, ...(overturned ? { overturned: previous } : {}) });
    if (overturned && changed) {
      for (const other of Object.values(tree.nodes)) {
        if (other.depends_on.includes(node.id) && other.status !== "dropped") revisit.add(other.id);
      }
    }
  }
  for (const { conflict, resolution, quote } of plannedResolutions) {
    conflict.status = "resolved";
    conflict.resolution = resolution;
    conflict.quote = quote;
    conflict.reply_index = replyIndex;
  }
  if (tree.phase === "awaiting_confirmation") tree.phase = "grilling";

  let jev: JevNote = { ok: true };
  let report: ConflictReport = { created: [], possible: [] };
  try {
    report = await checkContradictions(tree, await getJudge());
  } catch (error) {
    jev = jevFailure(tree, "contradictions", error);
  }

  return {
    recorded,
    conflicts_resolved: plannedResolutions.map(({ conflict }) => conflict.label),
    new_conflicts: report.created.map((conflict) => describeConflict(tree, conflict)),
    possible_tensions: report.possible,
    still_unanswered: Object.values(tree.nodes)
      .filter((node) => node.status === "asked")
      .map((node) => node.label),
    built_on_an_overturned_decision: [...revisit],
    jev,
    next_step:
      "Reshape the tree if the answers call for it (add / revise / drop), then run `next`. " +
      "New conflicts will be listed there for the user to resolve.",
  };
}

export async function cmdClose(tree: Tree, getJudge: JudgeSource): Promise<Out> {
  if (tree.phase === "confirmed") throw new GrillError("This session is already confirmed.");
  const unfinished = Object.values(tree.nodes).filter((node) => node.status === "open" || node.status === "asked");
  const openConflicts = tree.conflicts.filter((conflict) => conflict.status === "open");
  if (unfinished.length > 0 || openConflicts.length > 0) {
    throw new GrillError(
      `Cannot close: ${unfinished.length} decision point(s) unsettled ` +
        `(${unfinished.map((node) => node.label ?? node.id).join(", ") || "none"}), ` +
        `${openConflicts.length} conflict(s) open. Run \`next\`.`,
    );
  }

  let jev: JevNote = { ok: true };
  let unsupported: TreeNode[] = [];
  let report: ConflictReport = { created: [], possible: [] };
  try {
    const judge = await getJudge();
    report = await checkContradictions(tree, judge);
    unsupported = await checkSupport(tree, judge);
  } catch (error) {
    jev = jevFailure(tree, "close", error);
  }

  const warnings: string[] = [];
  if (report.created.length > 0) {
    return {
      closed: false,
      vetoed_by: "conflict",
      conflicts: report.created.map((conflict) => describeConflict(tree, conflict)),
      jev,
      next_step: "The decision model found decisions that contradict each other. Run `next` and put the conflict to the user.",
    };
  }
  if (unsupported.length > 0) {
    if (tree.end_vetoes < MAX_END_VETOES) {
      tree.end_vetoes += 1;
      for (const node of unsupported) {
        node.status = "asked";
        node.reconfirm = true;
        note(node, "end vetoed by decision model", `support ${node.support?.p}`);
      }
      return {
        closed: false,
        vetoed_by: "unsupported",
        end_vetoes: tree.end_vetoes,
        end_vetoes_left: MAX_END_VETOES - tree.end_vetoes,
        reconfirm: unsupported.map((node) => ({
          label: node.label,
          id: node.id,
          title: node.title,
          recorded_decision: node.decision,
          quote: node.quote,
          jev_p_supported: node.support?.p,
        })),
        jev,
        next_step:
          "The decision model could not see the user's own words behind these decisions. Run `next`; they come back as " +
          "questions marked `reconfirm`. Ask the user to confirm each one in a sentence.",
      };
    }
    for (const node of unsupported) {
      warnings.push(
        `${node.label}: The decision model still sees weak support (${node.support?.p}); the veto budget is spent, so the user decides.`,
      );
    }
  }

  tree.phase = "awaiting_confirmation";
  return {
    closed: true,
    phase: tree.phase,
    warnings,
    jev,
    decisions_markdown: exportMarkdown(tree),
    next_step:
      "Show the user the decision list as it is and ask whether it is the shared understanding. " +
      "Do not act on it until they confirm; then run `confirm` with their reply.",
  };
}

export function cmdConfirm(tree: Tree, payload: { reply?: unknown; quote?: unknown }): Out {
  if (tree.phase !== "awaiting_confirmation") {
    throw new GrillError("Nothing to confirm yet: run `close` first, and show the user the list it returns.");
  }
  const reply = typeof payload.reply === "string" ? payload.reply : "";
  const quote = typeof payload.quote === "string" ? payload.quote : "";
  if (!quoteIsVerbatim(reply, quote)) {
    throw new GrillError('confirm needs the user\'s "reply" and a "quote" copied word for word from it.');
  }
  tree.statements.push({ at: now(), kind: "confirmation", text: reply });
  tree.phase = "confirmed";
  return { confirmed: true, quote: squash(quote), decisions_markdown: exportMarkdown(tree) };
}

export function cmdStatus(tree: Tree): Out {
  const count = (status: Status): number =>
    Object.values(tree.nodes).filter((node) => node.status === status).length;
  return {
    topic: tree.topic,
    decision: tree.decision,
    phase: tree.phase,
    round: tree.round,
    counts: {
      open: count("open"),
      asked: count("asked"),
      decided_by_user: count("user"),
      adopted_by_jev: count("auto"),
      dropped: count("dropped"),
      open_conflicts: tree.conflicts.filter((conflict) => conflict.status === "open").length,
    },
    end_vetoes: tree.end_vetoes,
    jev_calls: tree.log.filter((entry) => entry.error === undefined).length,
    jev_failures: tree.log.filter((entry) => entry.error !== undefined).length,
    nodes: Object.values(tree.nodes).map((node) => ({
      id: node.id,
      label: node.label,
      status: node.status,
      title: node.title,
      depends_on: node.depends_on,
      decision: node.decision,
    })),
  };
}

const labelOrder = (label: string | undefined): number => Number(label?.slice(1) ?? 0);

export function exportMarkdown(tree: Tree): string {
  const decided = Object.values(tree.nodes)
    .filter(isDecided)
    .sort((a, b) => (a.round ?? 0) - (b.round ?? 0) || labelOrder(a.label) - labelOrder(b.label));
  const lines = [`# ${tree.topic}：决定清单`, ""];
  decided.forEach((node, index) => {
    let source: string;
    if (node.status === "user") {
      source = `你定 · ${node.label} · 原话"${node.quote ?? ""}"`;
    } else {
      const triage = node.triage;
      const score =
        triage?.basis === "implied" ? `你的话已隐含 ${triage.implied}` : `低风险易改 ${triage?.low_stakes}`;
      source = `代定 · ${node.label} · ${triage?.model ?? "JEV"} ${score}`;
    }
    lines.push(`${index + 1}. **${node.title}**：${node.decision}（${source}）`);
  });
  const resolved = tree.conflicts.filter((conflict) => conflict.status === "resolved");
  if (resolved.length > 0) {
    lines.push("", "## 已化解的矛盾", "");
    for (const conflict of resolved) {
      lines.push(
        `- ${conflict.label}（${tree.nodes[conflict.a]?.label} 与 ${tree.nodes[conflict.b]?.label}）：` +
          `${conflict.resolution}（原话"${conflict.quote ?? ""}"）`,
      );
    }
  }
  const dropped = Object.values(tree.nodes).filter((node) => node.status === "dropped");
  if (dropped.length > 0) {
    lines.push("", "## 不再需要决定", "");
    for (const node of dropped) {
      lines.push(`- **${node.title}**：${node.history.at(-1)?.detail ?? ""}`);
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- CLI

function readPayload(): Record<string, unknown> {
  // Accessing process.stdin first can put the pipe in non-blocking mode mid-payload.
  const text = isatty(0) ? "" : readFileSync(0, "utf8");
  if (text.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new GrillError(`The payload on stdin is not a JSON object: ${error instanceof Error ? error.message : error}`);
  }
}

function load(file: string): Tree {
  if (!existsSync(file)) throw new GrillError(`No tree at ${file}. Run \`init\` first.`);
  return JSON.parse(readFileSync(file, "utf8")) as Tree;
}

function save(file: string, tree: Tree): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(tree, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
}

function sessionFile(id: string): string {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
    throw new GrillError("Expected the session id returned by init.");
  }
  const folder = resolve(tmpdir(), `grill-by-jev-${id}`);
  const file = resolve(folder, "tree.json");
  if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink() ||
      lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new GrillError("Refusing a linked temporary session.");
  }
  return file;
}

function discardSession(file: string): void {
  unlinkSync(file);
  try {
    rmdirSync(dirname(file));
  } catch (error) {
    // Keep unrelated files if the OS or another program put anything else here.
    if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
  }
}

async function main(argv: string[]): Promise<void> {
  const args = [...argv];
  const command = args.shift() ?? "";
  let path: string | undefined;
  let session: string | undefined;
  let force = false;
  let model: string | undefined;
  while (args.length > 0) {
    const flag = args.shift();
    if (flag === "--model") {
      const value = args.shift();
      if (!value?.trim() || value.startsWith("--") || model || !["doctor", "init"].includes(command)) {
        throw new GrillError("Use --model <name> once with doctor or init. A session keeps its selected model.");
      }
      model = value;
    } else if (flag === "--file" || flag === "--session") {
      const value = args.shift();
      if (!value || value.startsWith("--") || path || session) {
        throw new GrillError("Specify exactly one --session <id> or --file <path>.");
      }
      if (flag === "--file") path = value;
      else session = value;
    } else if (flag === "--force") force = true;
    else throw new GrillError(`Unknown argument: ${flag}`);
  }
  if (command === "models") {
    if (path || session || force) throw new GrillError("models takes no arguments.");
    console.log(JSON.stringify(modelInfo(), null, 2));
    return;
  }
  if (command === "init" && session) throw new GrillError("init creates a new session. Use status to inspect one.");
  if (force && (command !== "init" || !path)) throw new GrillError("--force requires init --file <path>.");
  if (command === "init" && !path) session = randomUUID();
  if (command !== "doctor" && !path && !session) {
    throw new GrillError("Use --session <id from init> or an explicit --file <path>. No session is selected by default.");
  }
  const file = session ? sessionFile(session) : resolve(path ?? ".");

  let out: Out;
  if (command === "doctor") {
    // Exercise structured state and criteria, which some providers reject even if a plain prompt works.
    const decision = selectDecision(model);
    const source = decision.provider === "magpie" ? "magpie" : "direct";
    try {
      const judge = await realJudge(decision);
      const result = await judge.evaluate({
        state: { text: "The sky is green." },
        questions: { check: { type: "noul", instructions: "Does the text say the sky is green?",
          criteria: { true: { what: "The text describes a green sky." }, false: "The text does not say this." } } },
      });
      out = { decision, jev: { ok: true, source, model: result.model, latency_ms: result.latency_ms }, thresholds: judge.thresholds };
    } catch (error) {
      out = { decision, jev: { ok: false, source, error: error instanceof Error ? error.message : String(error) } };
    }
  } else if (command === "init") {
    const payload = readPayload();
    const topic = typeof payload.topic === "string" ? payload.topic.trim() : "";
    const brief = typeof payload.brief === "string" ? payload.brief : "";
    if (topic === "" || brief.trim() === "") {
      throw new GrillError('init expects {"topic":"...","brief":"<what the user said, word for word>"}.');
    }
    if (existsSync(file) && !force) {
      throw new GrillError(`${file} already exists. Continue it with \`status\`, pick another --file, or pass --force.`);
    }
    const decision = selectDecision(model);
    if (session) mkdirSync(dirname(file), { mode: 0o700 });
    save(file, { ...newTree(topic, brief), decision });
    out = {
      decision,
      ...(session ? { session, args: ["--session", session] } : { created: file }),
      next_step: "Use these session args or the same --file for every command. Map the tree with `add`, then run `next`.",
    };
  } else if (command === "cancel") {
    if (!session) throw new GrillError("cancel only discards a temporary --session.");
    discardSession(file);
    out = { cancelled: true };
  } else if (command === "status" || command === "export") {
    const tree = load(file);
    out = command === "status" ? cmdStatus(tree) : { decisions_markdown: exportMarkdown(tree) };
  } else {
    const tree = load(file);
    // Pre-0.3 trees have no selection. Pin it when they first need a judge.
    const judge = () => realJudge(tree.decision ??= selectDecision());
    switch (command) {
      case "add":
        out = cmdAdd(tree, readPayload());
        break;
      case "given":
        out = cmdGiven(tree, readPayload());
        break;
      case "revise":
        out = cmdRevise(tree, readPayload());
        break;
      case "drop":
        out = cmdDrop(tree, readPayload());
        break;
      case "next":
        out = await cmdNext(tree, judge);
        break;
      case "answer":
        out = await cmdAnswer(tree, readPayload(), judge);
        break;
      case "close":
        out = await cmdClose(tree, judge);
        break;
      case "confirm":
        out = cmdConfirm(tree, readPayload());
        break;
      default:
        throw new GrillError(
          `Unknown command "${command}". Commands: models, doctor, init, given, add, revise, drop, next, answer, close, confirm, status, export.`,
        );
    }
    if (session && command === "confirm") discardSession(file);
    else save(file, tree);
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

function isEntryPoint(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const proxied = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (proxied && !process.env.NODE_USE_ENV_PROXY) {
    // Node's fetch ignores HTTPS_PROXY unless told otherwise; restart once with the switch on.
    const child = spawnSync(process.execPath, ["--disable-warning=UNDICI-EHPA", ...process.execArgv, ...process.argv.slice(1)], {
      stdio: "inherit",
      env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
    });
    process.exit(child.status ?? 1);
  }
  main(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${JSON.stringify({ error: message })}\n`);
    process.exit(1);
  });
}
