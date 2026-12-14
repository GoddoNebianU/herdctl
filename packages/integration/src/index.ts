/**
 * Merge queue, conflict manifest and post-merge checks (WP-8).
 *
 * Integration events are appended to the existing store/hash chain; task
 * events and the scheduler are untouched. Merges are prepared in a dedicated
 * worktree, checks run on the merged tree, target updates are compare-and-swap
 * and every push/merge needs an explicit approval hook (deny by default).
 */
export * from "./types";
export * from "./errors";
export * from "./git";
export * from "./queue";
export * from "./approval";
export * from "./integration";
