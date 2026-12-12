import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS, safePath } from "@contextpatrol/core/contracts";
import { excluded, supportedFile } from "@contextpatrol/core/source";
import { gitBytes } from "./git.ts";

export async function withSnapshot<T>(
  mirror: string,
  sha: string,
  use: (root: string, truncated: boolean) => Promise<T>,
): Promise<T> {
  const temporary = await mkdtemp(join(tmpdir(), "contextpatrol-"));
  const root = join(temporary, "tree");
  const git = async (args: string[], input?: string): Promise<string> =>
    new TextDecoder()
      .decode(
        await gitBytes(mirror, args, {
          cwd: root,
          workTree: root,
          env: { GIT_INDEX_FILE: join(temporary, "index") },
          input,
        }),
      )
      .trim();
  try {
    await mkdir(root);
    const commit = await git(["rev-parse", "--verify", `${sha}^{commit}`]);
    if (commit !== sha) throw new Error("Mirror commit mismatch");
    const listing = await git(["ls-tree", "-r", "-l", "-z", "--full-tree", commit]);
    let total = 0;
    let truncated = false;
    const selected: string[] = [];
    const entries = listing.split("\0").filter(Boolean);
    if (entries.length > LIMITS.maxEntries) throw new Error("Mirror tree exceeds entry limit");
    for (const entry of entries) {
      const match = /^(\d+) (\w+) [0-9a-f]+\s+(\d+|-)\t([\s\S]+)$/.exec(entry);
      if (!match) throw new Error("Invalid mirror tree");
      const [, mode, type, rawSize, path] = match;
      if (
        !path ||
        !safePath(path) ||
        excluded(path) ||
        !supportedFile(path) ||
        path.split("/").length > LIMITS.directoryDepth + 1 ||
        type !== "blob" ||
        (mode !== "100644" && mode !== "100755")
      ) {
        truncated = true;
        continue;
      }
      const size = Number(rawSize);
      if (!Number.isSafeInteger(size)) throw new Error("Invalid mirror blob size");
      if (size > LIMITS.maxFileBytes || selected.length >= LIMITS.maxFiles || total + size > LIMITS.maxSourceBytes) {
        truncated = true;
        continue;
      }
      selected.push(path);
      total += size;
    }
    if (selected.length) {
      await git(["read-tree", commit]);
      await git(["checkout-index", "-z", "--stdin"], `${selected.join("\0")}\0`);
    }
    return await use(root, truncated);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
