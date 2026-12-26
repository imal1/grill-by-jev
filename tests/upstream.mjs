// Optional source compatibility check. No upstream scripts or prompts are run.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkMatt } from "../.claude/skills/grill-by-jev/scripts/matt.ts";

const input = process.argv[2];
const temporary = input ? undefined : mkdtempSync(join(tmpdir(), "grill-upstream-"));
const root = temporary ?? resolve(input);
const project = "mattpocock/skills";

async function download(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { headers: { "User-Agent": "grill-by-jev" }, signal: AbortSignal.timeout(25000) });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      await response.body?.cancel();
      if (response.status < 500 || attempt === 2) throw new Error(url + " HTTP " + response.status);
    } catch (error) {
      if (attempt === 2 || !(error instanceof TypeError || error.name === "TimeoutError")) throw error;
    }
    await delay(500 * (attempt + 1));
  }
}

try {
  if (temporary) {
    const ref = process.env.MATT_REF || "main";
    if (ref !== "main" && !/^[a-f0-9]{40}$/.test(ref)) throw new Error("MATT_REF must be main or a full commit SHA");
    console.log(project, ref);
    const snapshot = await download("https://codeload.github.com/" + project + "/tar.gz/" + ref);
    for (const name of ["productivity/grill-me", "productivity/grilling",
      "engineering/grill-with-docs", "engineering/domain-modeling"]) {
      const file = "skills/" + name + "/SKILL.md";
      // Extract only named text members to stdout, never unpack archive paths onto the host.
      const text = execFileSync("tar", ["-xzOf", "-", "skills-" + ref + "/" + file], { input: snapshot });
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
  }
  for (const entry of ["grill-me", "grill-with-docs"]) {
    const result = checkMatt(entry, { agent: "codex", cwd: process.cwd(), root });
    console.log(entry, result.compatible ? "OK" : result.issues.join(", "));
    if (!result.compatible) process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message, error.cause?.message ?? "");
  process.exitCode = 1;
} finally {
  if (temporary) rmSync(temporary, { recursive: true, force: true });
}
