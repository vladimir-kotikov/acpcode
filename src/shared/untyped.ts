// Reading what comes in untyped (JSON, `_meta`, a thrown value) without
// asserting a shape onto it.
import { isMatching, P } from "ts-pattern";

/** `value` if it's an object, else an empty one: safe to read and spread. */
export const asRecord = (value: unknown): Record<string, unknown> =>
  isMatching(P.record(P.string, P._), value) ? value : {};

/** `_meta.jetbrains.air`: what JetBrains' AIR bridges add. */
export const asJetbrainsAirMeta = (
  meta: Record<string, unknown> | null | undefined,
): Record<string, unknown> => asRecord(asRecord(meta?.jetbrains).air);

export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);
