// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

const root = "packages/ts/";
const symbol = "serializeExactBinary";
export const writerPath = root + "src/" + symbol + ".ts";
const caller = root + "src/operationContract.ts";
const descriptor = root + "src/proto/generated/reallyme/codec/v1/codec_pb.ts";
const manifest = root + "package.json";

// A module export is internal only while npm has a closed set of public
// subpaths. Reject wildcard, alternate resolution and fallback targets.
const targets = new Map([
  [".", "./dist/index"],
  ["./proto", "./dist/proto"],
  ["./wasm/reallyme_codec_wasm.js", "./dist/wasm/reallyme_codec_wasm"],
  ["./wasm/reallyme_codec_wasm_bg.wasm", "./dist/wasm/reallyme_codec_wasm_bg.wasm"],
]);

function closedPackage(text) {
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    return false;
  }
  if (pkg?.name !== "@reallyme/codec" || pkg.type !== "module" ||
      pkg.main !== "./dist/index.js" || pkg.types !== "./dist/index.d.ts" ||
      ["module", "browser", "typesVersions", "typings", "imports", "react-native"].some((key) => Object.hasOwn(pkg, key)) ||
      !pkg.exports || typeof pkg.exports !== "object" || !Object.hasOwn(pkg.exports, ".")) return false;
  return Object.entries(pkg.exports).every(([key, entry]) => {
    const base = targets.get(key);
    if (!base || !entry || typeof entry !== "object" || !Object.hasOwn(entry, "default")) return false;
    if (base.endsWith(".wasm")) return Object.keys(entry).length === 1 && entry.default === base;
    return entry.default === base + ".js" && entry.types === base + ".d.ts" && Object.keys(entry).length === 2;
  });
}

// Compare complete token sequences including literal values. Comments and
// formatting cannot grant permission or invalidate an otherwise identical match.
function occurrences(tokens, pattern) {
  const positions = [];
  for (let i = 0; i + pattern.length <= tokens.length; i++) {
    if (tokens[i].value !== pattern[0].value) continue;
    if (pattern.every(({ value, literal }, j) =>
      tokens[i + j].value === value && tokens[i + j].literal === literal)) positions.push(i);
  }
  return positions;
}

const writer = `export const serializeExactBinary = <Desc extends DescMessage>(
  schema: Desc, message: MessageShape<Desc>,
): Uint8Array => {
  const root = reflect(schema, message, false);
  const plan = new SizePlan();
  const output = new Uint8Array(plan.message(root));
  try {
    const writer = new ExactWriter(output, plan.sizes);
    writer.message(root);
    if (writer.offset !== output.length) { providerFailure(); }
  } catch (error: unknown) {
    output.fill(0);
    throw error;
  } finally {
    plan.sizes.clear();
  }
  return output;
};`;

function approvedCaller(tokens, lex) {
  const required = [
    'import { serializeExactBinary } from "./serializeExactBinary.js";',
    'import { CodecApiOperationRequestSchema, CodecApiOperationResponseSchema } from "./proto/generated/reallyme/codec/v1/codec_pb.js";',
    "requestBytes = serializeExactBinary(CodecApiOperationRequestSchema, request);",
    "return processOperationRequestBytes(requestBytes, expected);",
    "finally { requestBytes.fill(0); }",
  ];
  const positions = required.map((code) => occurrences(tokens, lex(code)));
  return tokens.filter(({ value }) => value === symbol).length === 2 &&
    tokens.filter(referencesWriter).length === 3 &&
    positions.every((matches) => matches.length === 1) &&
    positions[2][0] < positions[3][0] && positions[3][0] < positions[4][0];
}

// JS string escapes are evaluated before URL escapes. A single pass misses
// escaped percent signs, identity escapes and continued string literals.
function decodeReference(text) {
  return text.replace(/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|u\{([\da-fA-F]{1,6})\}|(\r\n|[\r\n\u2028\u2029])|(.))/gu,
    (_, hex, unicode, point, continuation, identity) => {
      if (continuation) return "";
      if (identity) return identity;
      const code = Number.parseInt(hex ?? unicode ?? point, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
    })
    .replace(/%([\da-f]{2})/giu, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replaceAll("\\", "/").toLowerCase();
}

function referencesWriter({ value, literal }) {
  return value === symbol || Boolean(literal && decodeReference(literal).includes(symbol.toLowerCase()));
}

export {
  manifest,
  caller,
  root,
  descriptor,
  closedPackage,
  occurrences,
  writer,
  approvedCaller,
  decodeReference,
  symbol,
  referencesWriter,
};
