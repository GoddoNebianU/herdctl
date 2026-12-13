const SPINNER_CLASS = "[\\u2800-\\u28FF]";

export function isSpinnerChar(value: string | undefined): boolean {
  return value !== undefined && /[\u2800-\u28FF]/u.test(value);
}

export type AgentState = "busy" | "idle" | "blocked" | "unknown";

export interface FooterInfo {
  elapsed?: string;
  elapsedSeconds?: number;
  contextPct?: number;
  contextWindow?: string;
  costUsd?: number;
  model?: string;
  cwdHint?: string;
  raw?: string;
}

export interface TitleInfo {
  state: AgentState;
  task: string;
}

export function stripAnsi(value: string): string {
  return value
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

export function isOmpTitle(title: string): boolean {
  return /^π(?:\s|$)/u.test(stripAnsi(title).trim());
}

export function parseTitle(title: string): TitleInfo {
  const text = stripAnsi(title).trim();
  const idle = new RegExp(`^π\\s*>\\s*`, "u").exec(text);
  if (idle) {
    return { state: "idle", task: text.slice(idle[0].length).trim() };
  }
  const busy = new RegExp(`^π\\s*${SPINNER_CLASS}\\s*`, "u").exec(text);
  if (busy) {
    return { state: "busy", task: text.slice(busy[0].length).trim() };
  }
  const prefix = /^π\s*/u.exec(text);
  if (prefix) {
    return { state: "unknown", task: text.slice(prefix[0].length).trim() };
  }
  return { state: "unknown", task: text };
}

export function parseDuration(value: string): number | undefined {
  const pattern = /(\d+(?:\.\d+)?)\s*([dhms])/gi;
  let total = 0;
  let found = false;
  for (const match of value.matchAll(pattern)) {
    const amount = Number(match[1]);
    const unit = match[2]?.toLowerCase();
    if (!Number.isFinite(amount) || !unit) continue;
    const multiplier = unit === "d" ? 86400 : unit === "h" ? 3600 : unit === "m" ? 60 : 1;
    total += amount * multiplier;
    found = true;
  }
  return found ? total : undefined;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "-";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const restSeconds = Math.round(seconds % 60);
  if (minutes < 60) return restSeconds ? `${minutes}m${restSeconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes ? `${hours}h${restMinutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days}d${restHours}h` : `${days}d`;
}

export function parseFooter(text: string): FooterInfo {
  const lines = stripAnsi(text)
    .split("\n")
    .map((line) => line.trimEnd());
  const footerLine = [...lines]
    .reverse()
    .find((line) => line.includes("◫") && /[\d.]+%\/[\d.]+[kKmM]?/u.test(line));
  if (!footerLine) return {};

  const info: FooterInfo = { raw: footerLine };
  for (const rawPart of footerLine.split("·")) {
    const part = rawPart.trim();
    if (!part) continue;

    if (info.contextPct === undefined) {
      const context = /◫\s*([\d.]+)%\/([\d.]+[kKmM]?)/u.exec(part);
      if (context) {
        info.contextPct = Number(context[1]);
        info.contextWindow = context[2];
      }
    }
    if (info.costUsd === undefined) {
      const cost = /\$([\d.]+)/u.exec(part);
      if (cost) info.costUsd = Number(cost[1]);
    }
    const startsWithTime = new RegExp(`^\\s*(?:${SPINNER_CLASS}\\s*)?\\d`, "u").test(part);
    if (info.elapsed === undefined && startsWithTime && !part.includes("%")) {
      const elapsed = /(\d+(?:\.\d+)?[dhms](?:\s*\d+[smh])?)/u.exec(part);
      const elapsedText = elapsed?.[1];
      if (elapsedText) {
        info.elapsed = elapsedText;
        info.elapsedSeconds = parseDuration(elapsedText);
      }
    }
    if (info.model === undefined) {
      const model = /◒\s*(.+)$/u.exec(part);
      if (model) info.model = model[1]?.trim();
    }
    if (info.cwdHint === undefined && /^[🗑📁]/u.test(part)) {
      info.cwdHint = part.slice(2).trim();
    }
  }
  return info;
}

const BORDER_ONLY = /^[\s─━│┃╭╮╰╯├┤┬┴┼═║╔╗╚╝╠╣╦╩╬▐▌█▓▒░]+$/u;
const COMPOSER_ONLY = /^\s*▐.*▌\s*$/u;

export function cleanPane(text: string): string[] {
  const rawLines = stripAnsi(text).replaceAll("\r", "").split("\n");
  const kept: string[] = [];
  for (const rawLine of rawLines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      kept.push("");
      continue;
    }
    if (BORDER_ONLY.test(line) || COMPOSER_ONLY.test(line)) continue;
    if (line.includes("◫") && /[\d.]+%\/[\d.]+[kKmM]?/u.test(line)) continue;
    if (new RegExp(`^\\s*${SPINNER_CLASS}\\s+\\d+[dhms].*·.*\\$`, "u").test(line)) continue;
    if (/^\s*\d+(?:\.\d+)?s\s+·\s+\d+(?:\.\d+)?[KM]? tok\s+·/u.test(line)) continue;
    kept.push(line);
  }

  const collapsed: string[] = [];
  for (const line of kept) {
    if (!line.trim()) {
      if (collapsed.length && collapsed[collapsed.length - 1] !== "") collapsed.push("");
      continue;
    }
    collapsed.push(line);
  }
  while (collapsed[0] === "") collapsed.shift();
  while (collapsed[collapsed.length - 1] === "") collapsed.pop();
  return collapsed;
}

export function lastMeaningfulLine(lines: string[]): string | undefined {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) continue;
    if (BORDER_ONLY.test(line) || COMPOSER_ONLY.test(line)) continue;
    if (line.includes("◫") && /[\d.]+%\/[\d.]+[kKmM]?/u.test(line)) continue;
    return line;
  }
  return undefined;
}

export function detectAttention(lines: string[]): string | undefined {
  const tail = lines.slice(-12).join("\n");
  const hasAllow = /(?:^|\n)\s*(?:[▸►❯>]\s*)?Allow\b/mu.test(tail);
  const hasDeny = /(?:^|\n)\s*(?:[▸►❯>]\s*)?Deny\b/mu.test(tail);
  if (hasAllow && hasDeny) return "approval prompt";
  const hasApprove = /(?:^|\n)\s*(?:[▸►❯>]\s*)?Approve\b/mu.test(tail);
  const hasReject = /(?:^|\n)\s*(?:[▸►❯>]\s*)?Reject\b/mu.test(tail);
  if (hasApprove && hasReject) return "approval prompt";
  if (/\[[yYnN]\/[yYnN]\]/u.test(tail)) return "yes/no prompt";
  if (/Press\s+(?:Enter|Esc)\b.*\b(?:allow|approve|confirm|cancel)/iu.test(tail)) {
    return "confirmation prompt";
  }
  return undefined;
}

export function detectError(lines: string[]): string | undefined {
  const tail = lines.slice(-4);
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const line = tail[index]?.trim();
    if (!line) continue;
    if (/^(?:✖|⛔)\s/u.test(line)) return line.slice(0, 160);
    if (/^(?:Error|error):\s/u.test(line)) return line.slice(0, 160);
    if (/(?:EADDRINUSE|ENOENT|Module not found|Command failed|TypeError:)/u.test(line)) {
      return line.slice(0, 160);
    }
  }
  return undefined;
}
