import { homedir } from "node:os";

const tty = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== "dumb";
const paint = (code: string) => (value: string) => (tty ? `\x1b[${code}m${value}\x1b[0m` : value);

export const color = {
  dim: paint("2"),
  bold: paint("1"),
  green: paint("32"),
  yellow: paint("33"),
  red: paint("31"),
  cyan: paint("36"),
};

export function shortHome(path: string): string {
  const home = homedir();
  if (path === home) return "~";
  if (path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path;
}

export function truncate(value: string, width: number): string {
  if (width <= 0) return "";
  if (value.length <= width) return value;
  if (width <= 1) return value.slice(0, width);
  return `${value.slice(0, width - 1)}…`;
}

export function stateColor(state: string, width?: number): string {
  const label = width === undefined ? state : state.padEnd(width);
  if (state === "idle") return color.green(label);
  if (state === "busy") return color.yellow(label);
  if (state === "blocked") return color.red(label);
  return color.dim(label);
}

export function renderTable(rows: string[][], header = true): string {
  if (rows.length === 0) return "";
  const columns = Math.max(...rows.map((row) => row.length));
  const widths = Array.from({ length: columns }, (_, index) =>
    Math.max(...rows.map((row) => (row[index] ?? "").length)),
  );
  return rows
    .map((row) =>
      row
        .map((cell, index) => {
          if (index === row.length - 1) return cell;
          return cell.padEnd(widths[index] ?? 0);
        })
        .join("  ")
        .trimEnd(),
    )
    .slice(header ? 0 : 1)
    .join("\n");
}

export function formatAge(mtimeMs: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - mtimeMs) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatUsd(value: number | undefined): string {
  return value === undefined ? "-" : `$${value.toFixed(2)}`;
}

export function formatPct(value: number | undefined): string {
  return value === undefined ? "-" : `${value.toFixed(1)}%`;
}
