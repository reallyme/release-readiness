// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { extname } from "node:path";

export const escapeRegExpLiteral = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

export const scrubProtoCommentsAndStrings = (source) => {
  let output = "";
  let state = "normal";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === "normal") {
      if (character === "/" && next === "/") {
        output += "  ";
        index += 1;
        state = "line-comment";
      } else if (character === "/" && next === "*") {
        output += "  ";
        index += 1;
        state = "block-comment";
      } else if (character === '"' || character === "'") {
        output += " ";
        state = character === '"' ? "double-quoted-string" : "single-quoted-string";
      } else {
        output += character;
      }
      continue;
    }
    if (state === "line-comment") {
      if (character === "\n") {
        output += "\n";
        state = "normal";
      } else {
        output += " ";
      }
      continue;
    }
    if (state === "block-comment") {
      if (character === "*" && next === "/") {
        output += "  ";
        index += 1;
        state = "normal";
      } else {
        output += character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (character === "\\" && next !== undefined) {
      output += next === "\n" ? " \n" : "  ";
      index += 1;
    } else if (
      (state === "double-quoted-string" && character === '"') ||
      (state === "single-quoted-string" && character === "'")
    ) {
      output += " ";
      state = "normal";
    } else {
      output += character === "\n" ? "\n" : " ";
    }
  }
  return output;
};

const javascriptSlashStartsRegex = (source, index) => {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/u.test(source[cursor])) {
    cursor -= 1;
  }
  if (cursor < 0) {
    return true;
  }
  return "=(:,[!&|?;{}".includes(source[cursor]);
};

export const scrubJavaScriptCommentsAndStrings = (source, options = {}) => {
  const preserveStrings = options.preserveStrings ?? false;
  const preserveComments = options.preserveComments ?? false;
  let output = "";
  let state = "normal";
  let regexCharacterClass = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === "normal") {
      if (character === "/" && next === "/") {
        output += preserveComments ? "//" : "  ";
        index += 1;
        state = "line-comment";
      } else if (character === "/" && next === "*") {
        output += preserveComments ? "/*" : "  ";
        index += 1;
        state = "block-comment";
      } else if (character === "/" && javascriptSlashStartsRegex(source, index)) {
        output += preserveStrings ? character : " ";
        regexCharacterClass = false;
        state = "regex";
      } else if (character === '"' || character === "'" || character === "`") {
        output += preserveStrings ? character : " ";
        state =
          character === '"'
            ? "double-quoted-string"
            : character === "'"
              ? "single-quoted-string"
              : "template-string";
      } else {
        output += character;
      }
      continue;
    }
    if (state === "line-comment") {
      if (character === "\n") {
        output += "\n";
        state = "normal";
      } else {
        output += preserveComments ? character : " ";
      }
      continue;
    }
    if (state === "block-comment") {
      if (character === "*" && next === "/") {
        output += preserveComments ? "*/" : "  ";
        index += 1;
        state = "normal";
      } else {
        output += preserveComments ? character : character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (state === "regex") {
      if (character === "\\" && next !== undefined) {
        output += preserveStrings ? `${character}${next}` : next === "\n" ? " \n" : "  ";
        index += 1;
      } else if (character === "[") {
        output += preserveStrings ? character : " ";
        regexCharacterClass = true;
      } else if (character === "]") {
        output += preserveStrings ? character : " ";
        regexCharacterClass = false;
      } else if (character === "/" && !regexCharacterClass) {
        output += preserveStrings ? character : " ";
        state = "normal";
      } else {
        output += preserveStrings ? character : character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (character === "\\" && next !== undefined) {
      output += preserveStrings ? `${character}${next}` : next === "\n" ? " \n" : "  ";
      index += 1;
    } else if (
      (state === "double-quoted-string" && character === '"') ||
      (state === "single-quoted-string" && character === "'") ||
      (state === "template-string" && character === "`")
    ) {
      output += preserveStrings ? character : " ";
      state = "normal";
    } else {
      output += preserveStrings ? character : character === "\n" ? "\n" : " ";
    }
  }
  return output;
};

const rustRawStringStart = (source, index) => {
  let cursor = index;
  if (source[cursor] === "b" && source[cursor + 1] === "r") {
    cursor += 2;
  } else if (source[cursor] === "r") {
    cursor += 1;
  } else {
    return null;
  }
  let hashCount = 0;
  while (source[cursor] === "#") {
    hashCount += 1;
    cursor += 1;
  }
  if (source[cursor] !== '"') {
    return null;
  }
  return {
    length: cursor - index + 1,
    terminator: `"${"#".repeat(hashCount)}`,
  };
};

export const scrubRustCommentsAndStrings = (source) => {
  let output = "";
  let state = "normal";
  let blockDepth = 0;
  let rawTerminator = "";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === "normal") {
      if (character === "/" && next === "/") {
        output += "  ";
        index += 1;
        state = "line-comment";
      } else if (character === "/" && next === "*") {
        output += "  ";
        index += 1;
        blockDepth = 1;
        state = "block-comment";
      } else {
        const rawStart = rustRawStringStart(source, index);
        if (rawStart !== null) {
          output += " ".repeat(rawStart.length);
          index += rawStart.length - 1;
          rawTerminator = rawStart.terminator;
          state = "raw-string";
        } else if (character === '"') {
          output += " ";
          state = "quoted-string";
        } else {
          output += character;
        }
      }
      continue;
    }
    if (state === "line-comment") {
      if (character === "\n") {
        output += "\n";
        state = "normal";
      } else {
        output += " ";
      }
      continue;
    }
    if (state === "block-comment") {
      if (character === "/" && next === "*") {
        output += "  ";
        index += 1;
        blockDepth += 1;
      } else if (character === "*" && next === "/") {
        output += "  ";
        index += 1;
        blockDepth -= 1;
        if (blockDepth === 0) {
          state = "normal";
        }
      } else {
        output += character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (state === "quoted-string") {
      if (character === "\\" && next !== undefined) {
        output += next === "\n" ? " \n" : "  ";
        index += 1;
      } else if (character === '"') {
        output += " ";
        state = "normal";
      } else {
        output += character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (source.startsWith(rawTerminator, index)) {
      output += " ".repeat(rawTerminator.length);
      index += rawTerminator.length - 1;
      state = "normal";
    } else {
      output += character === "\n" ? "\n" : " ";
    }
  }
  return output;
};

export const scrubSlashCommentsAndStrings = (source, options = {}) => {
  const preserveComments = options.preserveComments ?? false;
  let output = "";
  let state = "normal";
  let blockDepth = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === "normal") {
      if (character === "/" && next === "/") {
        output += preserveComments ? "//" : "  ";
        index += 1;
        state = "line-comment";
      } else if (character === "/" && next === "*") {
        output += preserveComments ? "/*" : "  ";
        index += 1;
        blockDepth = 1;
        state = "block-comment";
      } else if (source.startsWith('"""', index)) {
        output += "   ";
        index += 2;
        state = "triple-quoted-string";
      } else if (character === '"' || character === "'") {
        output += " ";
        state = character === '"' ? "double-quoted-string" : "single-quoted-string";
      } else {
        output += character;
      }
      continue;
    }
    if (state === "line-comment") {
      if (character === "\n") {
        output += "\n";
        state = "normal";
      } else {
        output += preserveComments ? character : " ";
      }
      continue;
    }
    if (state === "block-comment") {
      if (character === "/" && next === "*") {
        output += preserveComments ? "/*" : "  ";
        index += 1;
        blockDepth += 1;
      } else if (character === "*" && next === "/") {
        output += preserveComments ? "*/" : "  ";
        index += 1;
        blockDepth -= 1;
        if (blockDepth === 0) {
          state = "normal";
        }
      } else {
        output += preserveComments ? character : character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (state === "triple-quoted-string") {
      if (source.startsWith('"""', index)) {
        output += "   ";
        index += 2;
        state = "normal";
      } else {
        output += character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (character === "\\" && next !== undefined) {
      output += next === "\n" ? " \n" : "  ";
      index += 1;
    } else if (
      (state === "double-quoted-string" && character === '"') ||
      (state === "single-quoted-string" && character === "'")
    ) {
      output += " ";
      state = "normal";
    } else {
      output += character === "\n" ? "\n" : " ";
    }
  }
  return output;
};

export const scrubSlashCommentsPreservingStrings = (source) => {
  let output = "";
  let state = "normal";
  let blockDepth = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === "normal") {
      if (character === "/" && next === "/") {
        output += "  ";
        index += 1;
        state = "line-comment";
      } else if (character === "/" && next === "*") {
        output += "  ";
        index += 1;
        blockDepth = 1;
        state = "block-comment";
      } else {
        output += character;
        if (character === '"' || character === "'") {
          state = character === '"' ? "double-quoted-string" : "single-quoted-string";
        }
      }
      continue;
    }
    if (state === "line-comment") {
      if (character === "\n") {
        output += "\n";
        state = "normal";
      } else {
        output += " ";
      }
      continue;
    }
    if (state === "block-comment") {
      if (character === "/" && next === "*") {
        output += "  ";
        index += 1;
        blockDepth += 1;
      } else if (character === "*" && next === "/") {
        output += "  ";
        index += 1;
        blockDepth -= 1;
        if (blockDepth === 0) {
          state = "normal";
        }
      } else {
        output += character === "\n" ? "\n" : " ";
      }
      continue;
    }
    output += character;
    if (character === "\\" && next !== undefined) {
      output += next;
      index += 1;
    } else if (
      (state === "double-quoted-string" && character === '"') ||
      (state === "single-quoted-string" && character === "'")
    ) {
      state = "normal";
    }
  }
  return output;
};

export const scrubHashCommentsPreservingStrings = (source) =>
  source
    .split("\n")
    .map((line) => {
      let quote = null;
      for (let index = 0; index < line.length; index += 1) {
        const character = line[index];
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
        } else if (character === "#" && (index === 0 || /\s/u.test(line[index - 1]))) {
          return line.slice(0, index);
        }
      }
      return line;
    })
    .join("\n");

export const scrubHtmlComments = (source) => source.replace(/<!--[\s\S]*?-->/gu, (comment) =>
  comment.replace(/[^\n]/gu, " "));

export const scrubCommentsForAssertion = (path, source) => {
  const extension = extname(path).toLowerCase();
  if ([".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"].includes(extension)) {
    return scrubJavaScriptCommentsAndStrings(source, { preserveStrings: true });
  }
  if (
    [".c", ".cc", ".cpp", ".h", ".hpp", ".java", ".kt", ".kts", ".proto", ".rs", ".swift"]
      .includes(extension)
  ) {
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

export const parseSemver = (version) => {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(version);
  if (match === null) {
    return null;
  }
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
};

export const caretIncludes = (requirement, version) => {
  if (!requirement.startsWith("^")) {
    return requirement === version || requirement === `=${version}`;
  }
  const minimum = parseSemver(requirement.slice(1));
  const actual = parseSemver(version);
  if (minimum === null || actual === null || actual[0] !== minimum[0]) {
    return false;
  }
  if (minimum[0] === 0 && actual[1] !== minimum[1]) {
    return false;
  }
  // Cargo's ^0.0.x range ends before the next patch release.
  if (minimum[0] === 0 && minimum[1] === 0) {
    return actual[2] === minimum[2];
  }
  return (
    actual[1] > minimum[1] ||
    (actual[1] === minimum[1] && actual[2] >= minimum[2])
  );
};

export const assertValidIsoExpiry = (fail, expires, label, today = new Date().toISOString().slice(0, 10)) => {
  if (
    typeof expires !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(expires) ||
    !Number.isFinite(Date.parse(expires)) ||
    new Date(expires).toISOString().slice(0, 10) !== expires
  ) {
    fail(`${label} expires must be a valid YYYY-MM-DD date`);
  }
  if (expires < today) {
    fail(`${label} expired on ${expires} and requires re-review`);
  }
};
