// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

export { goDecoderSites } from "./sdk-go-decoders.mjs";
export { nativeExercises } from "./sdk-native-exercises.mjs";
import { coseSdkBindings } from "./protobuf-cose-sdk.mjs";
import { joseSdkBindings } from "./protobuf-jose-sdk.mjs";
import { MAX_DEPTH, MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";

const bridge = "crates/proto/schema/reallyme/mdoc/native/bridge/v1/native_bridge.proto";
const bindings = "crates/mdoc-ffi/bindings/";
const boundary = "// Begin schema-owned native error declarations.\n";
const preamble = "// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited\n" +
  "// SPDX-License-Identifier: MIT OR Apache-2.0\n\n";
const declarations = new Set(["public", "enum", "object", "class", "val", "fun", "func"]);
const readers = [
  { language: "kt", directory: "android", owner: "private object", header: "package com.reallyme.mdoc" },
  { language: "swift", directory: "swift", owner: "enum", header: "import Darwin\nimport ReallyMeMdocReaderNative" },
];

/** @param {import("./protobuf-lex.mjs").Tokens} tokens */
function balanced(tokens) {
  const pairs = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);
  const stack = [];
  for (const { value } of tokens) {
    const close = pairs.get(value);
    if (close) {
      if (stack.length >= MAX_DEPTH) return false;
      stack.push(close);
    } else if ([")", "]", "}"].includes(value) && stack.pop() !== value) return false;
  }
  return stack.length === 0;
}

/** @param {string} source @param {string} body @param {string} prefix @param {string} tail @param {string} language */
function matches(source, body, prefix, tail, language) {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES || Buffer.byteLength(body) > MAX_SOURCE_BYTES ||
      /[\0\uFFFD\r\u2028\u2029]/u.test(source)) return false;
  if (!body.startsWith(language === "kt" ? "public enum class ReaderNativeError" : "public enum ReaderNativeError") ||
      !body.endsWith("}\n") || !source.startsWith(prefix + body + tail)) return false;
  return [body, boundary, tail].every(part => source.indexOf(part) === source.lastIndexOf(part));
}

// The response owner must share file-private storage with these declarations.
// Match a unique regenerated fragment after a closed file preamble. Never
// credit the surrounding file, an annotated copy or a conditional declaration.
/** @param {ReadonlySet<string>} files @param {ReadonlySet<string>} generated
 * @param {(path:string)=>string} read @param {(path:string)=>void} reject */
export function readerBindings(files, generated, read, reject) {
  /** @type {Map<string, Set<number>>} */
  const recognized = new Map();
  for (const { language, directory, owner, header } of readers) {
    const name = "ReaderRequestEncoder." + language;
    const path = bindings + directory + "/" + name;
    const fragment = "scripts/native/" + name + ".inc";
    if (!generated.has(fragment)) continue;
    if (!files.has(bridge) || !files.has(path) || !files.has(fragment) || generated.has(path)) {
      reject(path);
      continue;
    }
    const source = read(path);
    const body = read(fragment);
    const prefix = preamble + header + "\n\n" + boundary;
    const tail = "\n" + owner + " NativeReaderResponse {\n";
    if (!matches(source, body, prefix, tail, language)) {
      reject(path);
      continue;
    }
    const start = prefix.split("\n").length;
    const end = start + body.split("\n").length - 1;
    // Check the fragment on its own, so no closing brace or comment in
    // the owner can complete an otherwise incomplete generated declaration.
    let invalid = false;
    const rejectSyntax = () => { invalid = true; };
    const fragmentTokens = tokenize(body, language, rejectSyntax);
    const tokens = tokenize(source, language, rejectSyntax);
    if (invalid || !balanced(fragmentTokens)) {
      reject(path);
      continue;
    }
    /** @type {Set<number>} */
    const indices = new Set();
    for (const [i, token] of tokens.entries()) {
      if (token.line >= start && token.line < end && declarations.has(token.value)) indices.add(i);
    }
    recognized.set(path, indices);
  }
  return recognized;
}

/** @param {ReadonlySet<string>} files @param {ReadonlySet<string>} generated
 * @param {(path:string)=>string} read @param {(reason:string)=>void} rejectAbi
 * @param {(path:string)=>void} rejectReader */
export function sdkBindings(files, generated, read, rejectAbi, rejectReader) {
  /** @param {string} code @param {string} language */
  const lex = (code, language) => tokenize(code, language, (_line, reason) => rejectAbi(reason));
  const verified = coseSdkBindings(files, generated, read, lex, rejectAbi);
  for (const [path, indices] of joseSdkBindings(files, generated, read, lex)) verified.set(path, indices);
  for (const [path, indices] of readerBindings(files, generated, read, rejectReader)) verified.set(path, indices);
  return verified;
}
