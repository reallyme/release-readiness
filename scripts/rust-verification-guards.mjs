// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { rustTokens, rustTokenGroups } from "./rust-native-declarations.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens */

// A bare flag in a conjunction is necessary in every build satisfying
// that condition. Do not infer a requirement from any(), not() or values.
/** @param {Tokens} tokens */
export function requiredFlags(tokens) {
  const flags = new Set();
  if (tokens.length === 1) flags.add(tokens[0]?.value);
  if (tokens[0]?.value !== "all" || tokens[1]?.value !== "(" || tokens.at(-1)?.value !== ")") return flags;
  let depth = 0;
  let start = 2;
  for (let i = start; i < tokens.length; i++) {
    const value = tokens[i]?.value ?? "";
    if (depth === 0 && (value === "," || i === tokens.length - 1)) {
      if (i === start + 1) flags.add(tokens[start]?.value);
      start = i + 1;
    } else if (["(", "[", "{"].includes(value)) depth++;
    else if ([")", "]", "}"].includes(value)) depth--;
  }
  return flags;
}

// Only an inner guard covers the entire helper. Every alternative must
// positively require a verification build. A feature named "test", a
// negation or an additional runtime alternative is never sufficient.
/** @param {string} source */
export function mixedVerificationModule(source) {
  const tokens = rustTokens(source);
  if (tokens.slice(0, 7).map(t => t.value).join(" ") !== "# ! [ cfg ( any (") return false;
  const pairs = rustTokenGroups(tokens);
  const end = pairs?.get(6);
  if (!pairs || !end || tokens[end + 1]?.value !== ")" || tokens[end + 2]?.value !== "]") return false;
  let test = false;
  let proof = false;
  for (let start = 7; start < end;) {
    const last = tokens[start]?.value === "all" ? pairs.get(start + 1) : start;
    if (!last || last >= end || (last + 1 < end && tokens[last + 1]?.value !== ",")) return false;
    const flags = requiredFlags(tokens.slice(start, last + 1));
    if (!flags.has("test") && !flags.has("kani")) return false;
    test ||= flags.has("test");
    proof ||= flags.has("kani");
    start = last + 2;
  }
  return test && proof;
}
