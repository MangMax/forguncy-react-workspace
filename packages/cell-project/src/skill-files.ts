import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const specialistDirectories = [
  ".agents/skills/forguncy-frontend-library/",
  ".agents/skills/forguncy-react-dependency-selection/",
];

export async function specialistFiles(): Promise<Record<string, string>> {
  if (import.meta.url.endsWith(".js")) {
    return JSON.parse(await readFile(new URL("../../skills/specialists.json", import.meta.url), "utf8"));
  }
  // Only versioned resources are distributable. Include template dotfiles that npm pack would omit.
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ...specialistDirectories], { cwd: root, encoding: "utf8" });
  const contents: Record<string, string> = {};
  for (const path of tracked.split("\0").filter(Boolean)) {
    contents[path.slice(".agents/".length)] = (await readFile(join(root, path))).toString("base64");
  }
  for (const dir of specialistDirectories) {
    if (!contents[dir.slice(".agents/".length) + "SKILL.md"]) throw new Error("Missing specialist Skill at " + dir);
  }
  return contents;
}
