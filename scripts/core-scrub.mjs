// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { extname } from "node:path";

/** @param {string} value */
export const escapeRegExpLiteral = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** @typedef {"proto" | "javascript" | "rust" | "slash"} Syntax
 * @typedef {Readonly<{preserveComments?: boolean, preserveStrings?: boolean}>} ScrubOptions
 */

/** @param {string} source @param {number} start */
function javascriptSlashStartsRegex(source, start) {
  let cursor = start - 1;
  while (cursor >= 0 && /\s/u.test(source.charAt(cursor))) cursor -= 1;
  return cursor < 0 || "=(:,[!&|?;{}".includes(source.charAt(cursor));
}

/** @param {string} source @param {number} start @param {boolean} nested */
function blockCommentEnd(source, start, nested) {
  let depth = 1;
  let cursor = start + 2;
  while (cursor < source.length) {
    if (source.startsWith("*/", cursor)) {
      cursor += 2;
      if (--depth === 0) return cursor;
    } else if (nested && source.startsWith("/*", cursor)) {
      cursor += 2;
      depth += 1;
    } else {
      cursor += 1;
    }
  }
  return source.length;
}

/** @param {string} source @param {number} start @param {string} delimiter */
function delimitedEnd(source, start, delimiter) {
  const closing = source.indexOf(delimiter, start);
  return closing < 0 ? source.length : closing + delimiter.length;
}

/** @param {string} source @param {number} start */
function quotedEnd(source, start) {
  const delimiter = source.charAt(start);
  let characterClass = false;
  for (let cursor = start + 1; cursor < source.length; cursor += 1) {
    const current = source.charAt(cursor);
    if (current === "\\") {
      cursor += 1;
      continue;
    }
    if (delimiter === "/") {
      if (current === "[") characterClass = true;
      if (current === "]") characterClass = false;
    }
    if (!characterClass && current === delimiter) return cursor + 1;
  }
  return source.length;
}

/** @param {string} source @param {number} start */
function rustLiteralEnd(source, start) {
  const first = source.charAt(start);
  if (first === "'") {
    // A character containing a double quote must not hide the rest of
    // the file. A lifetime or label has no closing delimiter.
    const character = /^'(?:[^'\\\n\r]|\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]{1,12}\}|.))'/u
      .exec(source.slice(start, start + 18));
    return character ? start + character[0].length : start;
  }
  let prefix = start;
  if (first === "b" || first === "c") prefix += 1;
  if (source.charAt(prefix) !== "r") return start;
  let cursor = prefix + 1;
  while (source.charAt(cursor) === "#") cursor += 1;
  if (source.charAt(cursor) !== '"') return start;
  const hashes = source.slice(prefix + 1, cursor);
  return delimitedEnd(source, cursor + 1, '"' + hashes);
}

/** @param {string} source @param {number} start @param {Syntax} syntax */
function literalEnd(source, start, syntax) {
  const first = source.charAt(start);
  if (syntax === "slash" && source.startsWith('"""', start)) {
    return delimitedEnd(source, start + 3, '"""');
  }
  if (first === '"') return quotedEnd(source, start);
  if (syntax === "rust") return rustLiteralEnd(source, start);
  if (first === "'") return quotedEnd(source, start);
  if (syntax === "javascript" && (first === "`" || (first === "/" && javascriptSlashStartsRegex(source, start)))) {
    return quotedEnd(source, start);
  }
  return start;
}

/** @param {string} source @param {number} start @param {Syntax} syntax */
function commentEnd(source, start, syntax) {
  if (source.startsWith("//", start)) {
    const lineEnd = source.indexOf("\n", start + 2);
    return lineEnd < 0 ? source.length : lineEnd;
  }
  if (source.startsWith("/*", start)) {
    return blockCommentEnd(source, start, syntax === "rust" || syntax === "slash");
  }
  return start;
}

// The source checker indexes UTF-16 offsets. Replace each code unit rather
// than each Unicode scalar so symbols following non-BMP text stay aligned.
/** @param {string} source */
function mask(source) {
  return source.replace(/[^\n]/g, " ");
}

/** @param {string} source @param {Syntax} syntax @param {ScrubOptions} [options] */
function scrub(source, syntax, options = {}) {
  let output = "";
  let retained = 0;
  let cursor = 0;
  while (cursor < source.length) {
    const end = commentEnd(source, cursor, syntax);
    const comment = end > cursor;
    const next = comment ? end : literalEnd(source, cursor, syntax);
    if (next === cursor) {
      cursor += 1;
      continue;
    }
    if (!(comment ? options.preserveComments : options.preserveStrings)) {
      output += source.slice(retained, cursor) + mask(source.slice(cursor, next));
      retained = next;
    }
    cursor = next;
  }
  return output + source.slice(retained);
}

/** @param {string} source */
export const scrubProtoCommentsAndStrings = source => scrub(source, "proto");

/** @param {string} source @param {ScrubOptions} [options] */
export const scrubJavaScriptCommentsAndStrings = (source, options) => scrub(source, "javascript", options);

const MAX_RUST_ITEM_DEPTH = 256;

// Evidence for an owner or destructor must be present in the same build as
// the protected value. Only ordinary module scopes may enclose the item.
// Delimiters in comments and literals have already been masked at this point.
/** @param {string} scrubbed @param {number} offset */
export function unconditionalRustItem(scrubbed, offset) {
  const prefix = scrubbed.slice(0, offset);
  if (/#\s*!\s*\[\s*cfg(?:_attr)?\b/u.test(prefix)) return false;
  const conditional = /#\s*\[\s*(?:r#)?cfg(?:_attr)?\b/u;
  /** @type {Array<{start: number, end: number, close: string}>} */
  const parents = [];
  let start = 0;
  for (const token of prefix.matchAll(/[;()[\]{}]/gu)) {
    const value = token[0];
    if (value === ";") {
      start = token.index + 1;
    } else if (value === "{" || value === "(" || value === "[") {
      if (parents.length >= MAX_RUST_ITEM_DEPTH) return false;
      parents.push({ start, end: token.index, close: value === "{" ? "}" : value === "(" ? ")" : "]" });
      start = token.index + 1;
    } else {
      const parent = parents.pop();
      if (parent?.close !== value) return false;
      start = value === "}" ? token.index + 1 : parent.start;
    }
  }
  for (const parent of parents) {
    const head = prefix.slice(parent.start, parent.end);
    if (parent.close !== "}" || conditional.test(head) || !/\bmod\s+(?:r#)?\w+\s*$/u.test(head)) return false;
  }
  return !conditional.test(prefix.slice(start));
}

/** @param {string} source */
export const scrubRustCommentsAndStrings = source => scrub(source, "rust");

/** @param {string} source @param {Readonly<{preserveComments?: boolean}>} [options] */
export const scrubSlashCommentsAndStrings = (source, options) => scrub(source, "slash", options);

/** @param {string} source */
export const scrubSlashCommentsPreservingStrings = source => scrub(source, "slash", { preserveStrings: true });

/** @param {string} source */
export const scrubHashCommentsPreservingStrings = (source) =>
  source
    .split("\n")
    .map((line) => {
      let quote = null;
      for (let index = 0; index < line.length; index += 1) {
        const character = line.charAt(index);
        if (quote !== null) {
          if (character === "\\") {
            index += 1;
          } else if (character === quote) {
            quote = null;
          }
          continue;
        }
        if (character === '"' || character === "'") {
          quote = character;
        } else if (character === "#" && (index === 0 || /\s/u.test(line.charAt(index - 1)))) {
          return line.slice(0, index);
        }
      }
      return line;
    })
    .join("\n");

/** @param {string} source */
export const scrubHtmlComments = source => source.replace(/<!--[\s\S]*?-->/gu, mask);

/** @param {string} path @param {string} source */
export const scrubCommentsForAssertion = (path, source) => {
  const extension = extname(path).toLowerCase();
  if ([".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"].includes(extension)) {
    return scrubJavaScriptCommentsAndStrings(source, { preserveStrings: true });
  }
  if (
    [".c", ".cc", ".cpp", ".h", ".hpp", ".java", ".kt", ".kts", ".proto", ".rs", ".swift"]
      .includes(extension)
  ) {
    if (extension === ".rs") return scrub(source, "rust", { preserveStrings: true });
    if (extension === ".proto") return scrub(source, "proto", { preserveStrings: true });
    return scrubSlashCommentsPreservingStrings(source);
  }
  if ([".py", ".rb", ".sh", ".toml", ".yaml", ".yml"].includes(extension) || path.endsWith("/.gitignore")) {
    return scrubHashCommentsPreservingStrings(source);
  }
  if (extension === ".md") {
    return scrubHtmlComments(source);
  }
  return source;
};
