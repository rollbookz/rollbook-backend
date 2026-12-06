/**
 * Legal agreement registry.
 *
 * Each master agreement on chain stores only the SHA-256 of the executed GMRA
 * or MRA document. This module links that hash to where the document lives:
 * a document is registered only if its bytes hash to exactly the on-chain
 * value. The bytes are hashed and discarded; executed agreements are
 * confidential, so the backend keeps the location, never a copy.
 */
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export class DocumentError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

/** True for loopback, private, link-local and other non-public addresses. */
export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  const v6 = address.toLowerCase();
  if (v6.startsWith("::ffff:")) return isPrivateAddress(v6.slice(7));
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

/**
 * Downloads a public document over HTTPS to hash it. Refuses hosts that
 * resolve to private addresses (so the endpoint cannot be used to probe the
 * operator's network) and documents larger than `maxBytes`.
 */
export async function fetchDocument(
  url: string,
  maxBytes: number,
  resolve: (host: string) => Promise<{ address: string }[]> = (h) => lookup(h, { all: true }),
): Promise<{ bytes: Buffer; mediaType: string | null }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new DocumentError("not a valid URL");
  }
  if (parsed.protocol !== "https:") throw new DocumentError("only https URLs are fetched");
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host }] : await resolve(host);
  if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new DocumentError("the URL's host is not a public address");
  }

  const res = await fetch(parsed, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: { "user-agent": "rollbook-agreement-registry/0.1" },
  }).catch((err: unknown) => {
    throw new DocumentError(`could not fetch the document: ${err instanceof Error ? err.message : String(err)}`, 502);
  });
  if (!res.ok || !res.body) throw new DocumentError(`the document URL answered HTTP ${res.status}`, 502);
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new DocumentError(`document is larger than ${maxBytes} bytes`, 413);

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxBytes) throw new DocumentError(`document is larger than ${maxBytes} bytes`, 413);
    chunks.push(Buffer.from(chunk));
  }
  return { bytes: Buffer.concat(chunks), mediaType: res.headers.get("content-type") };
}
