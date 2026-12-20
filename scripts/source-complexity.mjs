// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

// Verb-based implementation file naming + structural complexity controls.
// Complements — and NEVER weakens — the mandatory 500-line production and
// 800-line separate-test ceilings.

export const FORBIDDEN_NOUN_BAG_STEMS = Object.freeze(new Set([
  "util", "utils", "utility", "utilities",
  "helper", "helpers", "misc", "common", "shared", "stuff", "general",
  "manager", "handler", "processor", "service", "base", "core_helpers", "misc_utils",
]));

// Structural, entrypoint, error, guarded-storage, and contract-role filenames
// that are legitimately noun-named rather than action-verb implementation modules.
export const STRUCTURAL_EXEMPT_STEMS = Object.freeze(new Set([
  "lib", "mod", "main", "build", "index", "facade",
  "error", "errors", "error_types", "error_reason", "error_aliases",
  "types", "constants", "config", "schema", "wire",
  "api", "abi", "ffi", "jni", "wasm", "exports", "boundary", "memory", "domain",
  "package", "contract", "contract_values", "contract_extensions", "manifest",
  "budget", "limits", "state", "context",
  "guarded_view", "secret_bytes", "secret_string", "secret_json_bytes", "secret_json_string",
  "json_bytes", "json_string",
]));

export const DEFAULT_ACTION_VERBS = Object.freeze(new Set([
  "accept", "add", "allocate", "analyze", "apply", "assert", "attest", "audit",
  "bind", "borrow", "build",
  "cache", "calculate", "canonicalize", "capture", "check", "classify", "clean", "clear", "close",
  "collect", "combine", "compare", "compile", "compose", "compress", "compute", "configure",
  "connect", "construct", "consume", "convert", "copy", "count", "create",
  "decode", "decompress", "decrypt", "define", "delegate", "delete", "deliver", "deny", "derive",
  "describe", "deserialize", "detect", "diff", "digest", "discover", "dispatch", "download", "drop",
  "emit", "encode", "encrypt", "enforce", "ensure", "enumerate", "escape", "evaluate", "exchange",
  "execute", "expand", "export", "extract",
  "fetch", "filter", "finalize", "find", "finish", "flush", "format", "forward", "frame", "freeze",
  "generate", "get", "grant", "group", "guard",
  "handle", "hash", "hydrate",
  "identify", "import", "index", "infer", "init", "initialize", "inject", "inspect", "install",
  "invoke", "issue", "join", "keep", "key",
  "launch", "lex", "link", "lint", "list", "load", "locate", "lock", "log", "lookup",
  "make", "map", "mark", "marshal", "match", "measure", "merge", "migrate", "mint", "monitor", "mount",
  "negotiate", "normalize", "notify", "open", "order", "output",
  "pack", "pad", "parse", "patch", "persist", "pick", "pin", "plan", "poll", "prepare", "present",
  "print", "probe", "process", "produce", "profile", "project", "prove", "provide", "prune", "publish",
  "pull", "purge", "push", "query", "queue",
  "read", "reconcile", "record", "recover", "redact", "reduce", "refresh", "register", "reject",
  "release", "remove", "render", "renew", "repair", "replace", "report", "request", "require",
  "reserve", "reset", "resolve", "restore", "restrict", "resume", "retain", "retrieve", "retry",
  "revoke", "rewrite", "rotate", "route", "run",
  "sample", "sanitize", "save", "scan", "schedule", "scope", "scrub", "seal", "search", "select",
  "send", "separate", "serialize", "serve", "set", "setup", "sign", "snapshot", "solve", "sort",
  "spawn", "split", "stage", "start", "stat", "stop", "store", "stream", "strip", "submit", "summarize",
  "sync", "tag", "test", "tokenize", "trace", "track", "transfer", "transform", "translate", "traverse",
  "trim", "truncate", "unbind", "unmarshal", "unpack", "unseal", "unwrap", "update", "upgrade", "upload",
  "use", "validate", "verify", "version", "view", "visit", "wait", "walk", "watch", "wipe", "wire",
  "wrap", "write", "zero", "zeroize",
]));

const COMPLEXITY_OPTION_KEYS = Object.freeze(new Set([
  "maxFunctionComplexity",
  "maxFunctionLines",
  "maxNestingDepth",
  "maxImports",
  "maxPublicSymbols",
  "maxResponsibilities",
]));

const NAMING_OPTION_KEYS = Object.freeze(new Set([
  "requireLeadingVerb",
  "extraVerbs",
  "exemptStems",
]));

export function validateVerbNamingOptions(value, language) {
  if (value === null || value === undefined || value === false) return null;
  if (value === true) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_POLICY_CONFIG,
      `${language} verbBasedNaming policy must be a boolean or configuration object`,
    );
  }
  for (const key of Object.keys(value)) {
    if (!NAMING_OPTION_KEYS.has(key)) {
      throw new PolicyError(
        POLICY_ERROR_CODES.INVALID_POLICY_CONFIG,
        `${language} verbBasedNaming contains unknown option "${key}"`,
      );
    }
  }
  if (value.requireLeadingVerb !== undefined && typeof value.requireLeadingVerb !== "boolean") {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, `${language} verbBasedNaming.requireLeadingVerb must be a boolean`);
  }
  for (const listKey of ["extraVerbs", "exemptStems"]) {
    if (value[listKey] !== undefined &&
        (!Array.isArray(value[listKey]) || value[listKey].some((v) => typeof v !== "string" || v.length === 0))) {
      throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, `${language} verbBasedNaming.${listKey} must be an array of non-empty strings`);
    }
  }
  return value;
}

export function validateComplexityOptions(value, language) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_POLICY_CONFIG,
      `${language} complexity policy must be an object`,
    );
  }
  for (const [key, limit] of Object.entries(value)) {
    if (!COMPLEXITY_OPTION_KEYS.has(key)) {
      throw new PolicyError(
        POLICY_ERROR_CODES.INVALID_POLICY_CONFIG,
        `${language} complexity policy contains unknown option "${key}"`,
      );
    }
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new PolicyError(
        POLICY_ERROR_CODES.INVALID_POLICY_CONFIG,
        `${language} complexity.${key} must be a positive safe integer`,
      );
    }
  }
  return value;
}

export function extractLeadingFilenameWord(filePath) {
  const base = posix.basename(filePath);
  const stem = base.replace(/\.(?:rs|ts|tsx|mts|cts|js|mjs|cjs|swift|kt|kts)$/u, "");
  const normalized = stem.replace(/^[_\-.]+/u, "");
  if (normalized.length === 0) return { stem: "", leadingWord: "" };
  const snakeOrKebab = normalized.split(/[_-]/u)[0];
  const camelMatch = /^([A-Z]?[a-z]+|[A-Z]+(?=[A-Z][a-z]|$))/u.exec(snakeOrKebab);
  const leadingWord = (camelMatch ? camelMatch[1] : snakeOrKebab).toLowerCase();
  return { stem: normalized.toLowerCase(), leadingWord };
}

export function checkVerbBasedFilename(filePath, options = {}) {
  const {
    isTest = false,
    isFacade = false,
    requireLeadingVerb = true,
    extraVerbs = [],
    exemptStems = [],
  } = options;
  if (isTest || isFacade) return null;
  const { stem, leadingWord } = extractLeadingFilenameWord(filePath);
  if (!stem) return null;
  const customExempt = new Set(exemptStems.map((value) => value.toLowerCase()));
  if (STRUCTURAL_EXEMPT_STEMS.has(stem) || customExempt.has(stem)) return null;
  if (FORBIDDEN_NOUN_BAG_STEMS.has(stem)) {
    return {
      rule: "SOURCE-002",
      file: filePath,
      rootCause: "non-verb-implementation-filename",
      remediation: "rename-to-action-verb-module",
      message: `${filePath} uses vague noun-bag filename "${stem}"; use a domain action verb (e.g. create, verify, encode, validate)`,
    };
  }
  if (!requireLeadingVerb) return null;
  const allowedVerbs = extraVerbs.length > 0
    ? new Set([...DEFAULT_ACTION_VERBS, ...extraVerbs.map((v) => v.toLowerCase())])
    : DEFAULT_ACTION_VERBS;
  if (!allowedVerbs.has(leadingWord)) {
    return {
      rule: "SOURCE-002",
      file: filePath,
      rootCause: "non-verb-implementation-filename",
      remediation: "rename-to-action-verb-module",
      message: `${filePath} implementation filename "${stem}" must begin with a domain action verb (leading word "${leadingWord}")`,
    };
  }
  return null;
}

const IMPORT_PATTERNS = Object.freeze({
  rust: /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?use[ \t]+/gmu,
  default: /^[ \t]*import\b/gmu,
});

const PUBLIC_SYMBOL_PATTERNS = Object.freeze({
  rust: /^[ \t]*pub[ \t]+(?:async[ \t]+|unsafe[ \t]+|const[ \t]+)?(?:fn|struct|enum|trait|type|const|static)\b/gmu,
  typescript: /^[ \t]*export[ \t]+(?:default[ \t]+)?(?:async[ \t]+)?(?:function|class|interface|type|enum|const)\b/gmu,
  javascript: /^[ \t]*export[ \t]+(?:default[ \t]+)?(?:async[ \t]+)?(?:function|class|const)\b/gmu,
  swift: /^[ \t]*(?:public|open)[ \t]+(?:final[ \t]+)?(?:func|struct|class|enum|protocol|actor|typealias|let|var)\b/gmu,
  kotlin: /^[ \t]*public[ \t]+(?:sealed[ \t]+|data[ \t]+|value[ \t]+|inline[ \t]+)?(?:fun|class|interface|object|typealias|val|var)\b/gmu,
});

function extractBraceBody(source, openBraceEnd) {
  let depth = 1;
  let cursor = openBraceEnd;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === "{") depth += 1;
    else if (source[cursor] === "}") depth -= 1;
    cursor += 1;
  }
  return source.slice(openBraceEnd, Math.max(openBraceEnd, cursor - 1));
}

// Measure control-flow nesting depth inside a function body by tracking only
// blocks opened by control-flow keywords (if/else/for/while/loop/match/switch/try/catch/when),
// ignoring struct/object/array literals.
function measureControlFlowNesting(body) {
  const controlFlowBeforeBrace = /\b(?:if|else|for|while|loop|match|when|switch|try|catch|finally)\b[^;{}]*$/u;
  const stack = [];
  let maxDepth = 0;
  let controlDepth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "{") {
      const lookback = body.slice(Math.max(0, i - 160), i);
      const isControl = controlFlowBeforeBrace.test(lookback);
      stack.push(isControl);
      if (isControl) {
        controlDepth += 1;
        if (controlDepth > maxDepth) maxDepth = controlDepth;
      }
    } else if (ch === "}" && stack.length > 0) {
      if (stack.pop()) controlDepth -= 1;
    }
  }
  return maxDepth;
}

function scanFunctions(scrubbedSource, language) {
  const patterns = [/\b(?:fn|function|func|fun)\s+([A-Za-z_][A-Za-z0-9_]*)[^{;]*\{/gu];
  if (language === "typescript" || language === "javascript") {
    patterns.push(/\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>\s*\{/gu);
  }
  let maxFunctionComplexity = 0;
  let mostComplexFunction = null;
  let maxFunctionLines = 0;
  let longestFunction = null;
  let maxNestingDepth = 0;

  for (const pattern of patterns) {
    for (const match of scrubbedSource.matchAll(pattern)) {
      const name = match[1];
      const body = extractBraceBody(scrubbedSource, match.index + match[0].length);
      const branches = (body.match(/\b(?:if|else\s+if|for|while|match|when|switch|case|catch)\b|&&|\|\|/gu) ?? []).length;
      const complexity = 1 + branches;
      const bodyLines = body.split("\n").length;
      const nesting = measureControlFlowNesting(body);
      if (complexity > maxFunctionComplexity) {
        maxFunctionComplexity = complexity;
        mostComplexFunction = name;
      }
      if (bodyLines > maxFunctionLines) {
        maxFunctionLines = bodyLines;
        longestFunction = name;
      }
      if (nesting > maxNestingDepth) maxNestingDepth = nesting;
    }
  }
  return { maxFunctionComplexity, mostComplexFunction, maxFunctionLines, longestFunction, maxNestingDepth };
}

export function measureSourceComplexity(scrubbedSource, language) {
  const importPattern = IMPORT_PATTERNS[language] ?? IMPORT_PATTERNS.default;
  const imports = (scrubbedSource.match(importPattern) ?? []).length;
  const pubPattern = PUBLIC_SYMBOL_PATTERNS[language];
  const publicSymbols = pubPattern ? (scrubbedSource.match(pubPattern) ?? []).length : 0;
  const responsibilities = (scrubbedSource.match(
    /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+|export[ \t]+|public[ \t]+|internal[ \t]+)?(?:struct|enum|class|trait|interface|protocol|actor)\b/gmu,
  ) ?? []).length;
  const fnMetrics = scanFunctions(scrubbedSource, language);
  return {
    imports,
    publicSymbols,
    responsibilities,
    ...fnMetrics,
  };
}

export function checkSourceComplexityLimits(filePath, scrubbedSource, language, limits = {}) {
  const diagnostics = [];
  const metrics = measureSourceComplexity(scrubbedSource, language);
  const checks = [
    ["maxFunctionComplexity", metrics.maxFunctionComplexity, "SOURCE-003", metrics.mostComplexFunction,
      `${filePath} function ${metrics.mostComplexFunction} has complexity ${metrics.maxFunctionComplexity}, exceeding ${limits.maxFunctionComplexity}`],
    ["maxFunctionLines", metrics.maxFunctionLines, "SOURCE-003", metrics.longestFunction,
      `${filePath} function ${metrics.longestFunction} spans ${metrics.maxFunctionLines} lines, exceeding ${limits.maxFunctionLines}`],
    ["maxNestingDepth", metrics.maxNestingDepth, "SOURCE-004", null,
      `${filePath} reaches control-flow nesting depth ${metrics.maxNestingDepth}, exceeding ${limits.maxNestingDepth}`],
    ["maxImports", metrics.imports, "SOURCE-005", null,
      `${filePath} has ${metrics.imports} imports, exceeding maxImports ${limits.maxImports}`],
    ["maxPublicSymbols", metrics.publicSymbols, "SOURCE-006", null,
      `${filePath} exposes ${metrics.publicSymbols} public symbols, exceeding ${limits.maxPublicSymbols}`],
    ["maxResponsibilities", metrics.responsibilities, "SOURCE-006", null,
      `${filePath} defines ${metrics.responsibilities} top-level types, exceeding maxResponsibilities ${limits.maxResponsibilities}`],
  ];
  for (const [key, observed, rule, symbol, message] of checks) {
    if (Number.isSafeInteger(limits[key]) && observed > limits[key]) {
      diagnostics.push({ rule, file: filePath, ...(symbol ? { symbol } : {}), message });
    }
  }
  return { metrics, diagnostics };
}
