/** One read-only Git command against a mirror, with a sandboxed configuration and bounded output. */

const DEFAULT_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export type GitOptions = {
  cwd?: string;
  env?: Record<string, string>;
  input?: string | undefined;
  workTree?: string;
  maxOutputBytes?: number;
  timeoutMs?: number;
};

export async function gitBytes(mirror: string, args: string[], options: GitOptions = {}): Promise<Uint8Array> {
  const maxBytes = options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES;
  const child = Bun.spawn(
    [
      "git",
      "-c",
      `safe.directory=${mirror}`,
      "--git-dir",
      mirror,
      ...(options.workTree === undefined ? [] : ["--work-tree", options.workTree]),
      "-c",
      "core.fsmonitor=false",
      "-c",
      "protocol.allow=never",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.protectHFS=true",
      "-c",
      "core.protectNTFS=true",
      ...args,
    ],
    {
      cwd: options.cwd ?? process.cwd(),
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_NO_LAZY_FETCH: "1",
        ...options.env,
      },
      stdin: options.input === undefined ? "ignore" : new TextEncoder().encode(options.input),
      stdout: "pipe",
      stderr: "ignore",
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    },
  );
  const reader = child.stdout.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        child.kill();
        throw new Error("Mirror output exceeds limit");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const code = await child.exited;
  if (code !== 0) throw new Error("Mirror command unavailable");
  return Buffer.concat(chunks);
}

export async function gitText(mirror: string, args: string[], options: GitOptions = {}): Promise<string> {
  return new TextDecoder().decode(await gitBytes(mirror, args, options)).trim();
}
