// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { decodeReference, root } from "./typescript-entrypoints.mjs";
import { posix } from "node:path";

function matchesCryptoModuleSpecifier(otherDir, literal, { noExt, stem }) {
  const decoded = decodeReference(literal);
  const normalized = decoded.replace(/[?#].*$/u, "").replace(/\.[cm]?[jt]s$/iu, "");
  if (normalized.startsWith(".")) return posix.join(otherDir, normalized) === noExt;
  return !normalized.endsWith("/gen/" + stem) &&
    (normalized === noExt || normalized.endsWith("/" + noExt) ||
      (normalized.startsWith("@reallyme/crypto/") && normalized.endsWith("/" + stem)));
}

function reExportsCryptoModule(otherPath, otherTokens, info) {
  const otherDir = posix.dirname(otherPath);
  const importedNames = new Set();
  for (let i = 0; i < otherTokens.length; i++) {
    if (otherTokens[i].value === "import") {
      let j = i + 1;
      if (otherTokens[j]?.value === "type") j++;
      const locals = [];
      let inBraces = false;
      let specifier;
      while (j < otherTokens.length && otherTokens[j].value !== ";") {
        const value = otherTokens[j].value;
        if (value === "from" && otherTokens[j + 1]?.literal) {
          specifier = otherTokens[j + 1].literal;
          break;
        }
        if (value === "{") inBraces = true;
        else if (value === "}") inBraces = false;
        else if (value === "as" && /^[A-Za-z_$][\w$]*$/u.test(otherTokens[j + 1]?.value ?? "")) {
          if (locals.length > 0) locals.pop();
          locals.push(otherTokens[j + 1].value);
          j++;
        } else if (value !== "*" && value !== "," && value !== "type" &&
            /^[A-Za-z_$][\w$]*$/u.test(value)) {
          locals.push(value);
        }
        j++;
      }
      if (specifier && matchesCryptoModuleSpecifier(otherDir, specifier, info)) {
        for (const name of locals) importedNames.add(name);
      }
    }
    if (otherTokens[i].value !== "export") continue;
    let j = i + 1;
    let depth = 0;
    while (j < otherTokens.length) {
      const value = otherTokens[j].value;
      if (["(", "[", "{"].includes(value)) depth++;
      else if ([")", "]", "}"].includes(value)) depth--;
      else if (depth === 0 && value === ";") break;
      if (depth === 0 && value === "from" && otherTokens[j + 1]?.literal) {
        if (matchesCryptoModuleSpecifier(otherDir, otherTokens[j + 1].literal, info)) return true;
      }
      j++;
    }
  }
  if (importedNames.size === 0) return false;
  // Detect indirect re-exports of imported helper bindings (`export { foo }`,
  // `export default foo`, `export const x = foo;`, or `const alias = foo; export { alias }`).
  const aliases = new Set(importedNames);
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < otherTokens.length; i++) {
      if (["const", "let", "var"].includes(otherTokens[i].value) &&
          /^[A-Za-z_$][\w$]*$/u.test(otherTokens[i + 1]?.value ?? "") &&
          otherTokens[i + 2]?.value === "=" &&
          aliases.has(otherTokens[i + 3]?.value) &&
          otherTokens[i + 4]?.value === ";") {
        if (!aliases.has(otherTokens[i + 1].value)) {
          aliases.add(otherTokens[i + 1].value);
          changed = true;
        }
      }
    }
  }
  for (let i = 0; i < otherTokens.length; i++) {
    if (otherTokens[i].value !== "export") continue;
    const next = otherTokens[i + 1]?.value;
    if (next === "default" && aliases.has(otherTokens[i + 2]?.value)) return true;
    if (next === "{") {
      for (let j = i + 2; j < otherTokens.length && otherTokens[j].value !== "}"; j++) {
        if (aliases.has(otherTokens[j].value)) return true;
      }
    }
    if (next === "const" && otherTokens[i + 3]?.value === "=" &&
        aliases.has(otherTokens[i + 4]?.value) &&
        [";", "as"].includes(otherTokens[i + 5]?.value)) {
      return true;
    }
  }
  return false;
}

function countCallArgs(tokens, openParen) {
  if (tokens[openParen]?.value !== "(") return undefined;
  if (tokens[openParen + 1]?.value === ")") return 0;
  let depth = 0;
  let count = 1;
  for (let i = openParen + 1; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (["(", "[", "{"].includes(value)) depth++;
    else if ([")", "]", "}"].includes(value)) {
      if (depth === 0) {
        // Ignore trailing comma before `)`.
        if (tokens[i - 1]?.value === ",") count--;
        return count;
      }
      depth--;
    } else if (depth === 0 && value === ",") {
      count++;
    }
  }
  return undefined;
}

function collectCryptoPackageUsage(trackedFiles, readText, isVerificationSource, lex, packagePrivate) {
  const usage = new Map();
  for (const path of packagePrivate.keys()) {
    usage.set(path, { imported: new Set(), arities: new Map(), members: new Map() });
  }
  const entrypoints = new Set([root + "src/index.ts", root + "src/proto.ts"]);
  for (const other of trackedFiles) {
    if (!other.startsWith(root + "src/") || !/\.[cm]?[jt]sx?$/iu.test(other) ||
        entrypoints.has(other) || isVerificationSource(other)) continue;
    const source = readText(other);
    if (source.length > 8 * 1024 * 1024) continue;
    const otherDir = posix.dirname(other);
    const decoded = decodeReference(source);
    const relevant = [...packagePrivate.entries()].filter(([p, info]) => p !== other && decoded.includes(info.stem));
    if (relevant.length === 0) continue;
    const otherTokens = lex(source);
    const localBindings = new Map();
    for (let i = 0; i < otherTokens.length; i++) {
      if (otherTokens[i].value !== "import") continue;
      let j = i + 1;
      if (otherTokens[j]?.value === "type") continue;
      const pairs = [];
      let specifier;
      while (j < otherTokens.length && otherTokens[j].value !== ";") {
        const value = otherTokens[j].value;
        if (value === "from" && otherTokens[j + 1]?.literal) {
          specifier = otherTokens[j + 1].literal;
          break;
        }
        if (value === "type") {
          // Skip inline `type Foo` inside `import { type Foo, bar }`.
          j += 2;
          continue;
        }
        if (/^[A-Za-z_$][\w$]*$/u.test(value)) {
          if (otherTokens[j + 1]?.value === "as" && /^[A-Za-z_$][\w$]*$/u.test(otherTokens[j + 2]?.value ?? "")) {
            pairs.push([value, otherTokens[j + 2].value]);
            j += 2;
          } else {
            pairs.push([value, value]);
          }
        }
        j++;
      }
      if (!specifier) continue;
      for (const [targetPath, info] of relevant) {
        if (!matchesCryptoModuleSpecifier(otherDir, specifier, info)) continue;
        const record = usage.get(targetPath);
        for (const [exported, local] of pairs) {
          record.imported.add(exported);
          localBindings.set(local, { targetPath, exported });
        }
      }
    }
    for (let i = 0; i < otherTokens.length; i++) {
      const binding = localBindings.get(otherTokens[i].value);
      if (!binding) continue;
      if (otherTokens[i - 1]?.value === "." || otherTokens[i - 1]?.value === "import") continue;
      const record = usage.get(binding.targetPath);
      if (otherTokens[i + 1]?.value === "(") {
        const args = countCallArgs(otherTokens, i + 1);
        if (args !== undefined) {
          if (!record.arities.has(binding.exported)) record.arities.set(binding.exported, new Set());
          record.arities.get(binding.exported).add(args);
        }
      } else if (otherTokens[i + 1]?.value === "." && /^[A-Za-z_$][\w$]*$/u.test(otherTokens[i + 2]?.value ?? "")) {
        if (!record.members.has(binding.exported)) record.members.set(binding.exported, new Set());
        record.members.get(binding.exported).add(otherTokens[i + 2].value);
      } else if (otherTokens[i - 1]?.value === "=" && otherTokens[i - 2]?.value === "}") {
        // Destructured member access: `const { a, b } = helper;`.
        let k = i - 3;
        while (k >= 0 && otherTokens[k].value !== "{") {
          const tok = otherTokens[k].value;
          if (/^[A-Za-z_$][\w$]*$/u.test(tok) && otherTokens[k - 1]?.value !== ":") {
            if (!record.members.has(binding.exported)) record.members.set(binding.exported, new Set());
            record.members.get(binding.exported).add(tok);
          }
          k--;
        }
      }
    }
  }
  return usage;
}

function parseTsParamList(tokens, openParen, { requireTypes = true } = {}) {
  if (tokens[openParen]?.value !== "(") return undefined;
  let depth = 0;
  let angle = 0;
  let closeParen = -1;
  const params = [];
  let current = [];
  for (let j = openParen + 1; j < tokens.length; j++) {
    const value = tokens[j].value;
    if (["(", "[", "{"].includes(value)) depth++;
    else if ([")", "]", "}"].includes(value)) {
      if (depth === 0 && value === ")") {
        if (current.length > 0) params.push(current);
        closeParen = j;
        break;
      }
      depth--;
    } else if (depth === 0 && value === "<" && tokens[j + 1]?.value !== "=") angle++;
    else if (depth === 0 && value === ">" && tokens[j - 1]?.value !== "=" && tokens[j + 1]?.value !== "=" && angle > 0) angle--;
    if (depth === 0 && angle === 0 && value === ",") {
      if (current.length > 0) params.push(current);
      current = [];
      continue;
    }
    current.push(tokens[j]);
  }
  if (closeParen < 0) return undefined;
  let minArgs = 0;
  let maxArgs = 0;
  for (const param of params) {
    if (param.some((t) => t.value === "any")) return undefined;
    const isRest = param[0]?.value === "." && param[1]?.value === "." && param[2]?.value === ".";
    const hasColon = param.some((t) => t.value === ":");
    if (requireTypes && !hasColon) return undefined;
    const isOptional = isRest || param.some((t) => t.value === "?" || t.value === "=");
    if (!isOptional) minArgs++;
    maxArgs = isRest ? Number.POSITIVE_INFINITY : maxArgs + 1;
  }
  return { minArgs, maxArgs, closeParen };
}

function extractObjectKeys(tokens, openBrace) {
  if (tokens[openBrace]?.value !== "{") return undefined;
  const keys = [];
  let depth = 0;
  let expectKey = true;
  for (let j = openBrace + 1; j < tokens.length; j++) {
    const value = tokens[j].value;
    if (["(", "[", "{"].includes(value)) {
      depth++;
      expectKey = false;
      continue;
    }
    if ([")", "]", "}"].includes(value)) {
      if (depth === 0 && value === "}") return { keys, closeBrace: j };
      depth--;
      continue;
    }
    if (depth !== 0) continue;
    if (value === ",") {
      expectKey = true;
      continue;
    }
    if (expectKey && /^[A-Za-z_$][\w$]*$/u.test(value)) {
      keys.push(value);
      expectKey = false;
    }
  }
  return undefined;
}

function hasImportedGeneratedType(tokens, typeName) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "import") continue;
    let j = i + 1;
    let found = false;
    let specifier;
    while (j < tokens.length && tokens[j].value !== ";") {
      if (tokens[j].value === "from" && tokens[j + 1]?.literal) {
        specifier = tokens[j + 1].literal;
        break;
      }
      if (tokens[j].value === typeName) found = true;
      j++;
    }
    if (found && specifier && /^\.\/gen\/[^/]+\.js$/u.test(specifier)) return true;
  }
  return false;
}

export {
  reExportsCryptoModule,
  collectCryptoPackageUsage,
  countCallArgs,
  parseTsParamList,
  hasImportedGeneratedType,
  extractObjectKeys,
};
