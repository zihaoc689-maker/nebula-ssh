import type { DbObjectItem } from "../types";

export interface RedisTreeNode {
  name: string;
  /** Exact raw key prefix (for folder nodes includes trailing ':'; for leaf nodes equals exact key name) (#3). */
  fullPath: string;
  children: Map<string, RedisTreeNode>;
  item?: DbObjectItem;
  count: number;
}

const STRICT_INT_RE = /^-?\d+$/;
const STRICT_FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const MAX_SAFE_BIGINT = 9007199254740991n;
const MIN_SAFE_BIGINT = -9007199254740991n;

/**
 * Scan raw JSON text (skipping string literals) for integer literals outside JS's
 * lossless IEEE-754 safe integer range [-9007199254740991, 9007199254740991] (#10).
 */
export function findUnsafeJsonIntegerTokens(rawJson: string): string[] {
  const unsafe: string[] = [];
  let i = 0;
  const n = rawJson.length;
  while (i < n) {
    const ch = rawJson[i]!;
    if (ch === '"') {
      i++;
      while (i < n) {
        if (rawJson[i] === "\\") {
          i += 2;
          continue;
        }
        if (rawJson[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if ((ch >= "0" && ch <= "9") || (ch === "-" && i + 1 < n && rawJson[i + 1]! >= "0" && rawJson[i + 1]! <= "9")) {
      const start = i;
      if (ch === "-") i++;
      let isFloat = false;
      while (i < n && rawJson[i]! >= "0" && rawJson[i]! <= "9") i++;
      if (i < n && rawJson[i] === ".") {
        isFloat = true;
        i++;
        while (i < n && rawJson[i]! >= "0" && rawJson[i]! <= "9") i++;
      }
      if (i < n && (rawJson[i] === "e" || rawJson[i] === "E")) {
        isFloat = true;
        i++;
        if (i < n && (rawJson[i] === "+" || rawJson[i] === "-")) i++;
        while (i < n && rawJson[i]! >= "0" && rawJson[i]! <= "9") i++;
      }
      const token = rawJson.slice(start, i);
      if (!isFloat && STRICT_INT_RE.test(token)) {
        try {
          const big = BigInt(token);
          if (big > MAX_SAFE_BIGINT || big < MIN_SAFE_BIGINT) {
            unsafe.push(token);
          }
        } catch {
          // ignore unparseable
        }
      }
      continue;
    }
    i++;
  }
  return unsafe;
}

/**
 * Strictly validate a Redis ZSet score string input (#11):
 * - Rejects empty/whitespace strings (NEVER converts "" to 0).
 * - Rejects NaN, Infinity, and malformed numbers.
 */
export function parseStrictRedisZSetScore(
  raw: string
): { ok: true; score: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "ZSet 分数不能为空，请输入有效数字。" };
  }
  if (!STRICT_FLOAT_RE.test(trimmed)) {
    return { ok: false, error: `ZSet 分数 "${trimmed}" 不是有效数字。` };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) {
    return { ok: false, error: `ZSet 分数 "${trimmed}" 超出有效数字范围。` };
  }
  return { ok: true, score: n };
}

/**
 * Verify that the Redis editor's loaded detail matches the live connection, DB namespace, and selected key (#2).
 */
export function isRedisEditorTargetAligned(input: {
  runtimeId: string;
  namespace: string;
  key: string;
  expectedRuntimeId?: string | null;
  expectedNamespace?: string | null;
  expectedKey?: string | null;
}): boolean {
  if (input.expectedRuntimeId && input.expectedRuntimeId !== input.runtimeId) return false;
  if (input.expectedNamespace && input.expectedNamespace !== input.namespace) return false;
  if (input.expectedKey && input.expectedKey !== input.key) return false;
  return true;
}

/**
 * Strictly validate a Redis TTL input string (#2):
 * - Rejects empty strings, whitespace, decimals (e.g. "0.5"), 0, and values < -1.
 * - Accepts ONLY -1 (persist) or positive integers >= 1.
 */
export function parseStrictRedisTtlInput(
  raw: string
): { ok: true; ttlSecs: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "TTL 不能为空；请输入大于 0 的整数秒数，或点击“设为永不过期”。",
    };
  }
  if (!STRICT_INT_RE.test(trimmed)) {
    return {
      ok: false,
      error: `TTL "${trimmed}" 必须是整数（>= 1 秒）或 -1（永不过期），不支持小数或非数字。`,
    };
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) {
    return { ok: false, error: "TTL 超出安全整数范围。" };
  }
  if (n === 0) {
    return {
      ok: false,
      error: "TTL 不能为 0（EXPIRE 0 会直接删除键）；如需删除请点击删除按钮，如需永不过期请设为 -1。",
    };
  }
  if (n < -1) {
    return {
      ok: false,
      error: "TTL 不能小于 -1；请输入正整数（>= 1）或 -1（永不过期）。",
    };
  }
  return { ok: true, ttlSecs: n };
}

/**
 * Escape Redis glob metacharacters (*, ?, [, ], \) so a literal prefix such as
 * `job[12]:` matches ONLY keys starting with `job[12]:` and never `job1:` or `job2:` (#3).
 */
export function escapeRedisGlobLiteral(prefix: string): string {
  return prefix.replace(/([\\*?[\]])/g, "\\$1");
}

export function buildRedisPrefixScanPattern(literalPrefix: string): string {
  return `${escapeRedisGlobLiteral(literalPrefix)}*`;
}

/**
 * Build a Redis namespace tree while preserving empty colon segments (e.g. `north::sales:one` ->
 * prefixes `north:`, `north::`, `north::sales:`) so folder prefix deletion never drifts (#3).
 */
export function buildRedisKeyTree(items: DbObjectItem[]): RedisTreeNode {
  const root: RedisTreeNode = { name: "", fullPath: "", children: new Map(), count: 0 };
  for (const item of items) {
    const parts = item.name.split(":");
    if (parts.length <= 1) {
      root.children.set(`__leaf__${item.name}`, {
        name: item.name,
        fullPath: item.name,
        children: new Map(),
        item,
        count: 1,
      });
      root.count++;
      continue;
    }
    let cur = root;
    cur.count++;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const isLast = i === parts.length - 1;
      // Preserve exact raw prefix INCLUDING trailing ":" for folder nodes and any empty segments
      const folderPrefix = `${parts.slice(0, i + 1).join(":")}:`;
      const mapKey = isLast ? `__leaf__${item.name}` : `dir:${part}`;
      let child = cur.children.get(mapKey);
      if (!child) {
        const displayLabel = isLast
          ? part === ""
            ? "(空末段)"
            : part
          : part === ""
            ? "(空段):"
            : `${part}:`;
        child = {
          name: displayLabel,
          fullPath: isLast ? item.name : folderPrefix,
          children: new Map(),
          item: isLast ? item : undefined,
          count: 0,
        };
        cur.children.set(mapKey, child);
      }
      child.count++;
      cur = child;
    }
  }
  return root;
}

export interface ValidatedNewRedisKey {
  key: string;
  keyType: string;
  value: unknown;
  ttlSecs: number;
  hasOuterWhitespace: boolean;
}

/**
 * Validate new Redis key payload (#4):
 * - Preserves raw key name verbatim (NEVER trims leading/trailing spaces).
 * - Rejects empty collections (hash {}, list [], set [], zset []) before touching Redis.
 * - Validates TTL strictly via `parseStrictRedisTtlInput`.
 */
export function validateNewRedisKeyPayload(input: {
  key: string;
  keyType: string;
  valueText: string;
  ttlText: string;
}): { ok: true; payload: ValidatedNewRedisKey } | { ok: false; error: string } {
  const { key, keyType, valueText, ttlText } = input;
  if (key.length === 0) {
    return { ok: false, error: "请输入 Redis 键名。" };
  }
  const ttlRes = parseStrictRedisTtlInput(ttlText);
  if (!ttlRes.ok) {
    return ttlRes;
  }

  let parsedVal: unknown = valueText;
  if (keyType !== "string") {
    const unsafeInts = findUnsafeJsonIntegerTokens(valueText);
    if (unsafeInts.length > 0) {
      return {
        ok: false,
        error: `检测到超出安全整数范围的大整数（${unsafeInts.slice(0, 3).join(", ")}），直接解析会导致精度失真或成员合并。请改用带双引号的字符串，例如 "${unsafeInts[0]}"。`,
      };
    }
    try {
      parsedVal = JSON.parse(valueText);
    } catch (err) {
      return { ok: false, error: `值不是合法的 JSON：${String(err)}` };
    }
  }

  if (keyType === "hash") {
    if (!parsedVal || typeof parsedVal !== "object" || Array.isArray(parsedVal)) {
      return { ok: false, error: "Hash 值必须是 JSON 对象，例如 {\"field\":\"value\"}。" };
    }
    if (Object.keys(parsedVal as Record<string, unknown>).length === 0) {
      return { ok: false, error: "Redis 不支持创建空 Hash 集合，请至少提供 1 个字段。" };
    }
  } else if (keyType === "list" || keyType === "set") {
    if (!Array.isArray(parsedVal)) {
      return { ok: false, error: `${keyType.toUpperCase()} 值必须是 JSON 数组，例如 ["a","b"]。` };
    }
    if (parsedVal.length === 0) {
      return {
        ok: false,
        error: `Redis 不支持创建空 ${keyType.toUpperCase()} 集合，请至少提供 1 个元素。`,
      };
    }
  } else if (keyType === "zset") {
    if (!Array.isArray(parsedVal)) {
      return {
        ok: false,
        error: 'ZSet 值必须是 JSON 数组，例如 [{"member":"alice","score":10}]。',
      };
    }
    if (parsedVal.length === 0) {
      return { ok: false, error: "Redis 不支持创建空 ZSet 集合，请至少提供 1 个成员。" };
    }
    for (let i = 0; i < parsedVal.length; i++) {
      const item = parsedVal[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, error: `ZSet 第 ${i + 1} 项必须是 { member, score } 对象。` };
      }
      const rec = item as Record<string, unknown>;
      if (rec.member === undefined || rec.member === null) {
        return { ok: false, error: `ZSet 第 ${i + 1} 项缺少 member 字段。` };
      }
      if (typeof rec.score !== "number" || !Number.isFinite(rec.score)) {
        return {
          ok: false,
          error: `ZSet 第 ${i + 1} 项的 score 必须是 JSON 数字（不能省略或使用字符串）。`,
        };
      }
    }
  }

  return {
    ok: true,
    payload: {
      key,
      keyType,
      value: parsedVal,
      ttlSecs: ttlRes.ttlSecs,
      hasOuterWhitespace: key !== key.trim(),
    },
  };
}

/**
 * Validate a Redis Hash field name for adding (#6):
 * - Preserves raw field name verbatim (NEVER trims).
 * - Reports exact existing-field collision and outer whitespace warning.
 */
export function validateRedisHashFieldAdd(
  fieldName: string,
  loadedFieldNames: string[]
): {
  ok: boolean;
  error: string | null;
  existsInLoaded: boolean;
  hasOuterWhitespace: boolean;
} {
  if (fieldName.length === 0) {
    return {
      ok: false,
      error: "请输入 Hash 字段名。",
      existsInLoaded: false,
      hasOuterWhitespace: false,
    };
  }
  return {
    ok: true,
    error: null,
    existsInLoaded: loadedFieldNames.includes(fieldName),
    hasOuterWhitespace: fieldName !== fieldName.trim(),
  };
}
