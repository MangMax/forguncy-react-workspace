import { beforeAll, vi } from "vitest";

// Keep one copy of each distinct startup notice per file. Stderr contract tests do not use this hook.
beforeAll(() => {
  const printed = new Set<string>();
  const write = process.stderr.write.bind(process.stderr);
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((...args) => {
    const [chunk] = args;
    if (typeof chunk === "string" && args.length === 1 &&
        (chunk.startsWith("React Fast Refresh is not wired") || chunk.startsWith("Local development configuration, audited at server start:"))) {
      if (printed.has(chunk)) return true;
      printed.add(chunk);
    }
    return write(...args);
  });
  return () => spy.mockRestore();
});
