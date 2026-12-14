/**
 * Experimental orchestration v2 entry point (WP-0 stub).
 *
 * The target architecture lives in docs/ORCHESTRATION-V2-RFC.md. WP-0 only
 * wires the engine flag; the core is introduced by WP-1 and later. This stub
 * must fail loudly rather than pretend to run.
 */
import { HerdError } from "./errors";

export const V2_EXPERIMENTAL_MESSAGE =
  "HERD_ENGINE=v2 is experimental and not implemented yet; unset HERD_ENGINE or set it to v1";

export async function runPlanV2(): Promise<never> {
  throw new HerdError(V2_EXPERIMENTAL_MESSAGE);
}
