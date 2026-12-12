import { gitBytes, gitText } from "./git.ts";

/** The document is larger than the caller accepts; the size is known before any content is read. */
export class DocumentTooLarge extends Error {}

/** One eligible blob of a mirror commit, bounded by the caller's byte limit. */
export async function mirrorDocument(
  mirror: string,
  commit: string,
  path: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const size = Number(await gitText(mirror, ["cat-file", "-s", `${commit}:${path}`]));
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error("Document unavailable");
  }
  if (size > maxBytes) throw new DocumentTooLarge("Document exceeds the limit");
  const bytes = await gitBytes(mirror, ["cat-file", "blob", `${commit}:${path}`], {
    maxOutputBytes: maxBytes + 1,
  });
  if (bytes.byteLength > maxBytes) {
    throw new DocumentTooLarge("Document exceeds the limit");
  }
  return bytes;
}
