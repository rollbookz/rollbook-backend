// A minimal Rollbook webhook receiver. Node 22, no dependencies.
//
//   ROLLBOOK_WEBHOOK_SECRET=whsec_... node examples/webhook-receiver.mjs
//
// It checks the signature over the raw body, rejects old timestamps, drops
// events it has already handled, and for notices recomputes the SHA-256 of
// the canonical JSON so a changed notice is caught.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const SECRET = process.env.ROLLBOOK_WEBHOOK_SECRET;
const PORT = Number(process.env.PORT ?? 8080);
const TOLERANCE_SECS = 300;
if (!SECRET) throw new Error("set ROLLBOOK_WEBHOOK_SECRET to the secret shown when the webhook was created");

/** `Rollbook-Signature: t=<unix>,v1=<hex>` where v1 = HMAC-SHA256(secret, "<t>.<raw body>"). */
export function signatureValid(header, rawBody, now = Math.floor(Date.now() / 1000)) {
  const parts = Object.fromEntries((header ?? "").split(",").map((kv) => kv.trim().split("=")));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1 || Math.abs(now - t) > TOLERANCE_SECS) return false;
  const expected = createHmac("sha256", SECRET).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Same canonical form as the backend: keys sorted at every level. */
function canonicalJson(value) {
  const sort = (v) =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]))
        : v;
  return JSON.stringify(sort(value));
}

/** True when a notice's stated sha256 matches its content. */
export function noticeIntact(data) {
  const { notice_id: _id, body_text: _text, sha256, ...payload } = data;
  return createHash("sha256").update(canonicalJson(payload)).digest("hex") === sha256;
}

// Delivery is at least once, so remember event ids. Use a database in production.
const seen = new Set();

createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8");

  if (!signatureValid(req.headers["rollbook-signature"], raw)) {
    res.writeHead(401).end("bad signature");
    return;
  }
  const event = JSON.parse(raw);
  if (!seen.has(event.id)) {
    seen.add(event.id);
    if (event.type.startsWith("notice.") && !noticeIntact(event.data)) {
      console.error("notice does not match its hash", event.id);
    } else {
      console.log(event.type, event.id, event.data.title ?? "");
    }
  }
  // Answer 2xx quickly; anything else is retried.
  res.writeHead(204).end();
}).listen(PORT, () => console.log(`listening on :${PORT}`));
