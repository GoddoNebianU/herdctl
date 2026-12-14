const GLOB_CHARS = /[*?]/;

export interface ScopePattern {
  raw: string;
  segments: string[];
  tail: boolean;
}

function trimSlashes(value: string): string {
  let result = value.replace(/\/+/g, "/");
  while (result.startsWith("./")) result = result.slice(2);
  if (result.length === 0) return ".";
  if (result.length > 1) result = result.replace(/\/+$/, "");
  return result;
}

export function normalizeScope(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (/^\.\/+$/.test(trimmed)) return ".";
  return trimSlashes(trimmed);
}

export function parseScope(raw: string): ScopePattern | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const trailingSlash = /\/+$/.test(trimmed);
  const normalized = normalizeScope(trimmed);
  if (normalized === "." || normalized === "/") {
    return { raw: trimmed, segments: [], tail: true };
  }
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;
  return { raw: trimmed, segments, tail: trailingSlash };
}

function restIsDoubleStar(segments: string[], index: number): boolean {
  for (let cursor = index; cursor < segments.length; cursor += 1) {
    if (segments[cursor] !== "**") return false;
  }
  return true;
}

function pathOverlap(
  left: ScopePattern,
  leftIndex: number,
  right: ScopePattern,
  rightIndex: number,
  memo: Map<string, boolean>,
): boolean {
  const key = `${leftIndex}:${rightIndex}`;
  const cached = memo.get(key);
  if (cached !== undefined) return cached;

  const leftDone = leftIndex >= left.segments.length;
  const rightDone = rightIndex >= right.segments.length;
  let result: boolean;

  if (leftDone && rightDone) {
    result = true;
  } else if (leftDone) {
    result = left.tail || restIsDoubleStar(right.segments, rightIndex);
  } else if (rightDone) {
    result = right.tail || restIsDoubleStar(left.segments, leftIndex);
  } else {
    const leftSegment = left.segments[leftIndex]!;
    const rightSegment = right.segments[rightIndex]!;
    if (leftSegment === "**") {
      result =
        pathOverlap(left, leftIndex + 1, right, rightIndex, memo) ||
        pathOverlap(left, leftIndex, right, rightIndex + 1, memo);
    } else if (rightSegment === "**") {
      result =
        pathOverlap(left, leftIndex, right, rightIndex + 1, memo) ||
        pathOverlap(left, leftIndex + 1, right, rightIndex, memo);
    } else {
      result =
        segmentsOverlap(leftSegment, rightSegment) &&
        pathOverlap(left, leftIndex + 1, right, rightIndex + 1, memo);
    }
  }

  memo.set(key, result);
  return result;
}

function restIsStars(value: string, index: number): boolean {
  for (let cursor = index; cursor < value.length; cursor += 1) {
    if (value[cursor] !== "*") return false;
  }
  return true;
}

function segmentsOverlap(left: string, right: string): boolean {
  const memo = new Map<string, boolean>();

  const walk = (leftIndex: number, rightIndex: number): boolean => {
    const key = `${leftIndex}:${rightIndex}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    const leftDone = leftIndex >= left.length;
    const rightDone = rightIndex >= right.length;
    let result: boolean;

    if (leftDone && rightDone) {
      result = true;
    } else if (leftDone) {
      result = restIsStars(right, rightIndex);
    } else if (rightDone) {
      result = restIsStars(left, leftIndex);
    } else {
      const leftChar = left[leftIndex]!;
      const rightChar = right[rightIndex]!;
      if (leftChar === "*" && walk(leftIndex + 1, rightIndex)) {
        result = true;
      } else if (rightChar === "*" && walk(leftIndex, rightIndex + 1)) {
        result = true;
      } else if (leftChar === "*" && rightChar === "*") {
        result = false;
      } else {
        const compatible =
          leftChar === "*" ||
          rightChar === "*" ||
          leftChar === "?" ||
          rightChar === "?" ||
          leftChar === rightChar;
        if (!compatible) {
          result = false;
        } else {
          const nextLeft = leftChar === "*" ? leftIndex : leftIndex + 1;
          const nextRight = rightChar === "*" ? rightIndex : rightIndex + 1;
          result = walk(nextLeft, nextRight);
        }
      }
    }

    memo.set(key, result);
    return result;
  };

  return walk(0, 0);
}

/**
 * True when two write scopes can name the same path. Glob syntax is limited to
 * `*` (within a segment), `**` (whole segments) and `?`. An entry ending in `/`
 * is a directory prefix; every other entry names one exact path.
 */
export function scopesOverlap(left: string, right: string): boolean {
  const leftPattern = parseScope(left);
  const rightPattern = parseScope(right);
  if (!leftPattern || !rightPattern) return false;
  return pathOverlap(leftPattern, 0, rightPattern, 0, new Map());
}

function segmentContains(pattern: string, value: string): boolean {
  const memo = new Map<string, boolean>();
  const walk = (patternIndex: number, valueIndex: number): boolean => {
    const key = `${patternIndex}:${valueIndex}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let result: boolean;
    if (patternIndex >= pattern.length) {
      result = valueIndex >= value.length;
    } else if (pattern[patternIndex] === "*") {
      result =
        walk(patternIndex + 1, valueIndex) ||
        (valueIndex < value.length && walk(patternIndex, valueIndex + 1));
    } else if (valueIndex >= value.length) {
      result = false;
    } else if (pattern[patternIndex] === "?" || pattern[patternIndex] === value[valueIndex]) {
      result = walk(patternIndex + 1, valueIndex + 1);
    } else {
      result = false;
    }

    memo.set(key, result);
    return result;
  };
  return walk(0, 0);
}

/**
 * True when a concrete path is inside a scope entry. A trailing `/` or a
 * trailing `**` makes the entry a prefix; any other entry names one path.
 * `*` and `?` match within a segment. This is lexical: symlinks are not
 * resolved and callers must resolve relative paths first.
 */
export function scopeContainsPath(rawScope: string, rawPath: string): boolean {
  const scope = parseScope(rawScope);
  if (!scope) return false;
  const normalizedPath = normalizeScope(rawPath);
  const pathSegments =
    normalizedPath === "."
      ? []
      : normalizedPath.split("/").filter((segment) => segment.length > 0);

  const memo = new Map<string, boolean>();
  const walk = (scopeIndex: number, pathIndex: number): boolean => {
    const key = `${scopeIndex}:${pathIndex}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let result: boolean;
    if (scopeIndex >= scope.segments.length) {
      result = pathIndex >= pathSegments.length || scope.tail;
    } else if (scope.segments[scopeIndex] === "**") {
      result =
        walk(scopeIndex + 1, pathIndex) ||
        (pathIndex < pathSegments.length && walk(scopeIndex, pathIndex + 1));
    } else if (pathIndex >= pathSegments.length) {
      result = false;
    } else {
      result =
        segmentContains(scope.segments[scopeIndex]!, pathSegments[pathIndex]!) &&
        walk(scopeIndex + 1, pathIndex + 1);
    }

    memo.set(key, result);
    return result;
  };

  return walk(0, 0);
}

function segmentMatches(pattern: string, segment: string): boolean {
  const memo = new Map<string, boolean>();
  const walk = (patternIndex: number, segmentIndex: number): boolean => {
    const key = `${patternIndex}:${segmentIndex}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    const patternDone = patternIndex >= pattern.length;
    const segmentDone = segmentIndex >= segment.length;
    let result: boolean;
    if (patternDone) {
      result = segmentDone;
    } else {
      const char = pattern[patternIndex]!;
      if (char === "*") {
        result =
          walk(patternIndex + 1, segmentIndex) ||
          (!segmentDone && walk(patternIndex, segmentIndex + 1));
      } else if (char === "?") {
        result = !segmentDone && walk(patternIndex + 1, segmentIndex + 1);
      } else {
        result =
          !segmentDone &&
          char === segment[segmentIndex] &&
          walk(patternIndex + 1, segmentIndex + 1);
      }
    }
    memo.set(key, result);
    return result;
  };
  return walk(0, 0);
}

/**
 * True when a write-scope pattern covers a repository-relative path. `*` and
 * `?` match inside one path segment, `**` matches whole segments, and a
 * pattern ending in `/` (or `.`) covers everything below it.
 */
export function scopeCoversPath(scope: string, path: string): boolean {
  const pattern = parseScope(scope);
  if (!pattern) return false;
  const normalizedPath = normalizeScope(path);
  const pathSegments =
    normalizedPath === "" || normalizedPath === "."
      ? []
      : normalizedPath.split("/").filter((segment) => segment.length > 0);
  const memo = new Map<string, boolean>();

  const walk = (patternIndex: number, pathIndex: number): boolean => {
    const key = `${patternIndex}:${pathIndex}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let result: boolean;
    if (patternIndex >= pattern.segments.length) {
      result = pattern.tail || pathIndex >= pathSegments.length;
    } else {
      const segment = pattern.segments[patternIndex]!;
      if (segment === "**") {
        if (patternIndex + 1 >= pattern.segments.length) {
          result = true;
        } else {
          result =
            walk(patternIndex + 1, pathIndex) ||
            (pathIndex < pathSegments.length && walk(patternIndex, pathIndex + 1));
        }
      } else if (pathIndex >= pathSegments.length) {
        result = false;
      } else {
        result =
          segmentMatches(segment, pathSegments[pathIndex]!) &&
          walk(patternIndex + 1, pathIndex + 1);
      }
    }
    memo.set(key, result);
    return result;
  };

  return walk(0, 0);
}
