import { join } from "node:path";

/** Filesystem-safe segment for one path component; never contains slashes. */
export function pathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_");
}

/** Evidence directory for one managed task attempt under the state root. */
export function evidenceDirFor(
  stateDir: string,
  project: string,
  nodeId: string,
  attempt: number,
): string {
  return join(stateDir, "evidence", pathSegment(project), pathSegment(nodeId), String(attempt));
}
