// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

/** @typedef {readonly {value:string}[]} Tokens */
const FLAGS = /[\p{ID_Start}_$][\p{ID_Continue}$]*/uy;
const EXPRESSION_PREFIX = new Set(["(", "[", "{", ",", ":", ";", "=", "?", "|", "&", "return", "throw", "case"]);

// A slash is a regexp delimiter only at an unambiguous expression start.
// A postfix TypeScript non-null assertion followed by division must leave
// the divisor visible to the policy scanner.
/** @param {Tokens} tokens */
function regexpStart(tokens) {
  let previous = tokens.length - 1;
  while (tokens[previous]?.value === "!") previous--;
  if (previous < 0) return true;
  const value = tokens[previous]?.value ?? "";
  const before = tokens[previous - 1]?.value;
  return (value === ">" && before === "=") ||
    (EXPRESSION_PREFIX.has(value) && before !== "." && !(value === "=" && before === "/"));
}

/** @param {string} source @param {number} slash */
function regexpEnd(source, slash, ruby = false) {
  let inClass = false;
  for (let i = slash + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") return undefined;
    if (ch === "\\") {
      const escaped = source[++i];
      if (!escaped || /[\r\n\u2028\u2029]/u.test(escaped)) return undefined;
    } else if (ch === "[" && !inClass) {
      inClass = true;
    } else if (ch === "]") {
      inClass = false;
    } else if (ch === "/" && (ruby || !inClass)) {
      // Ruby terminates slash literals even inside a character class.
      // Do not let an ambiguous delimiter consume a subsequent statement.
      if (inClass) return undefined;
      FLAGS.lastIndex = i + 1;
      FLAGS.exec(source);
      if (ruby && FLAGS.lastIndex && !/^[imxounes]+$/u.test(source.slice(i + 1, FLAGS.lastIndex))) return undefined;
      return FLAGS.lastIndex || i + 1;
    }
  }
  return undefined;
}

// Ruby slash literals can contain quote characters. Only recognize
// static patterns in an unambiguous expression position. Interpolation
// could execute code that a literal token would otherwise conceal.
/** @param {string} source @param {number} start @param {Tokens} tokens @param {string} language */
export function patternEnd(source, start, tokens, language) {
  const ruby = language === "rb" && ["[", "(", ",", "="].includes(tokens.at(-1)?.value ?? "");
  if (!ruby && !/^[cm]?[jt]sx?$/u.test(language)) return;
  if (!regexpStart(tokens)) return;
  const end = regexpEnd(source, start, ruby);
  if (ruby && end === undefined) return "unsupported Ruby pattern prevents source verification";
  if (ruby && /#(?:\{|@|\$)/u.test(source.slice(start, end))) {
    return "interpolated Ruby pattern prevents source verification";
  }
  return end;
}
