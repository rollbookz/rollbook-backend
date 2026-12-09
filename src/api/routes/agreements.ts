/** Master agreements and the legal-document registry. */
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { fetchDocument, sha256Hex, DocumentError } from "../../agreements/documents.js";
import * as store from "../../db/store.js";
import { syncAgreement } from "../../indexer/sync.js";
import { stellarAddress } from "../params.js";
import { HttpError, type ApiDeps } from "../server.js";

const id = z.object({ id: z.coerce.number().int().positive() });

export const agreementRoutes =
  ({ services: s }: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    async function view(agreement: Awaited<ReturnType<typeof store.getAgreement>> & object) {
      const document = (await store.getAgreementDocument(s.db, agreement.id)) ?? null;
      return {
        ...agreement,
        document,
        document_verified: document !== null && document.document_hash === agreement.terms.document_hash,
      };
    }

    app.get("/agreements", async (req) => {
      const q = z.object({ account: stellarAddress.optional() }).parse(req.query);
      const list = await store.listAgreements(s.db, q.account);
      return { agreements: await Promise.all(list.map(view)) };
    });

    app.get("/agreements/:id", async (req) => {
      const { id: agreementId } = id.parse(req.params);
      const a = await store.getAgreement(s.db, agreementId);
      if (!a) throw new HttpError(404, "unknown agreement");
      return view(a);
    });

    /**
     * Registers where the executed agreement lives. Either upload the bytes
     * (Content-Type application/pdf or application/octet-stream) or give a
     * public https URL to fetch. The document is accepted only if its SHA-256
     * equals the hash stored on chain.
     */
    app.post("/agreements/:id/document", async (req, reply) => {
      const { id: agreementId } = id.parse(req.params);
      let a = await store.getAgreement(s.db, agreementId);
      if (!a) {
        await syncAgreement(s, agreementId).catch(() => undefined);
        a = await store.getAgreement(s.db, agreementId);
      }
      if (!a) throw new HttpError(404, "unknown agreement");

      let bytes: Buffer;
      let location: string;
      let mediaType: string | null;
      let via: "upload" | "url";
      let filename: string | null = null;
      if (Buffer.isBuffer(req.body)) {
        const q = z.object({ filename: z.string().max(200).optional(), location: z.string().max(500).optional() }).parse(req.query);
        bytes = req.body;
        mediaType = String(req.headers["content-type"] ?? "") || null;
        filename = q.filename ?? null;
        location = q.location ?? `document-management:${q.filename ?? `agreement-${agreementId}`}`;
        via = "upload";
      } else {
        const body = z.object({ url: z.url() }).parse(req.body);
        const fetched = await fetchDocument(body.url, s.config.ROLLBOOK_MAX_DOCUMENT_BYTES);
        bytes = fetched.bytes;
        mediaType = fetched.mediaType;
        location = body.url;
        via = "url";
      }

      const computed = sha256Hex(bytes);
      if (computed !== a.terms.document_hash) {
        throw new DocumentError(
          `document SHA-256 ${computed} does not match the on-chain hash ${a.terms.document_hash}`,
          422,
        );
      }
      await store.saveAgreementDocument(s.db, {
        agreement_id: agreementId,
        document_hash: computed,
        location,
        media_type: mediaType,
        size_bytes: bytes.length,
        filename,
        verified_via: via,
      });
      return reply.status(201).send(await view(a));
    });

    /** Hashes a document without registering it, to compare with an on-chain hash. */
    app.post("/documents/hash", async (req) => {
      if (!Buffer.isBuffer(req.body)) throw new HttpError(415, "send the document as application/pdf or application/octet-stream");
      return { sha256: sha256Hex(req.body), size_bytes: req.body.length };
    });
  };
