import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function codeBody(code) {
  // Ignore the serialized sync comment emitted by both toolchains. Keep lines with trailing code.
  const syncComment = /^\/\* fgc-sync \{[^*\r\n]*\} \*\/\r?$/;
  return code.split("\n").filter(line => !syncComment.test(line)).join("\n");
}

try {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args.some(arg => !arg.trim())) {
    throw new Error("Usage: node compare-cell-code.mjs <artifact.js> <readback.json> <page-name> <cell>");
  }
  const [artifactPath, readbackPath, pageName, cell] = args;
  const [artifact, json] = await Promise.all([readFile(artifactPath), readFile(readbackPath, "utf8")]);
  const readback = JSON.parse(json);
  if (readback?.pageName !== pageName || readback?.cell !== cell) {
    throw new Error("The read-back page or cell does not match the requested target.");
  }
  if (typeof readback.code !== "string") throw new Error("The read-back JSON needs the complete Cell code.");
  const artifactBody = codeBody(artifact.toString("utf8"));
  const designerBody = codeBody(readback.code);
  if (!artifactBody.trim() || !designerBody.trim()) throw new Error("Both sides need nonempty Cell code.");

  const artifactCodeSha256 = sha256(artifactBody);
  const designerCodeSha256 = sha256(designerBody);
  const matches = artifactCodeSha256 === designerCodeSha256;
  process.stdout.write(`${JSON.stringify({
    pageName, cell, artifactFileSha256: sha256(artifact), artifactCodeSha256, designerCodeSha256, matches,
  })}\n`);
  process.exitCode = matches ? 0 : 1;
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
