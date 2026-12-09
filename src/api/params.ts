/** Validators shared by the routes, so a bad query is a 400 and not an empty list. */
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

/** A Stellar account (G...) or contract (C...) address. */
export const stellarAddress = z
  .string()
  .refine((v) => StrKey.isValidEd25519PublicKey(v) || StrKey.isValidContract(v), "not a Stellar address");

const STATUSES = ["Proposed", "Active", "Closed", "Cancelled", "Defaulted"] as const;

/** A comma list of repo statuses, for example `Active,Proposed`. */
export const repoStatuses = z
  .string()
  .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean))
  .pipe(z.array(z.enum(STATUSES)));
