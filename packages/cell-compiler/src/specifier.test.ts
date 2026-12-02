/**
 * `isSourceSpecifier`'s platform coverage, pinned where a regression is deliberate.
 *
 * The function decides whether a specifier names a file or a module id, and two layers — the
 * artifact boundary and the workspace contract — must give the same answer. On POSIX the test was
 * exact; the Windows shapes below were read as *module ids*, which would let a decision record
 * match a file path and would treat a Windows-absolute source import as a publishable package.
 */

import { describe, expect, it } from "vitest";

import { isSourceSpecifier } from "./specifier.ts";

describe("isSourceSpecifier: path shapes on both platforms are files", () => {
  it("classifies POSIX relative and absolute specifiers as source", () => {
    expect(isSourceSpecifier("./Button")).toBe(true);
    expect(isSourceSpecifier("../shared/util")).toBe(true);
    expect(isSourceSpecifier("/opt/project/src/App.tsx")).toBe(true);
  });

  it("classifies Windows drive-absolute specifiers as source", () => {
    // Forward- and backslash-separated, upper- and lower-case drive letters: Node accepts all of
    // these as absolute paths on win32, so the bundler can hand any of them back.
    expect(isSourceSpecifier("C:\\Users\\dev\\project\\src\\App.tsx")).toBe(true);
    expect(isSourceSpecifier("c:/users/dev/project/src/app.tsx")).toBe(true);
    expect(isSourceSpecifier("D:\\worktrees\\cell\\index.ts")).toBe(true);
  });

  it("classifies Windows UNC and rooted-backslash specifiers as source", () => {
    expect(isSourceSpecifier("\\\\server\\share\\project\\src\\App.tsx")).toBe(true);
    expect(isSourceSpecifier("\\Users\\dev\\project\\src\\App.tsx")).toBe(true);
  });

  it("does not classify package ids as source", () => {
    expect(isSourceSpecifier("react")).toBe(false);
    expect(isSourceSpecifier("@scope/ui")).toBe(false);
    expect(isSourceSpecifier("es-toolkit/compat")).toBe(false);
    // A drive-letter-shaped string without a following separator is not an absolute path — `c:x`
    // is drive-*relative* on Windows — so it must not be read as a file either.
    expect(isSourceSpecifier("c:relative")).toBe(false);
  });
});
