// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { readerBindings } from "../scripts/protobuf-sdk-bindings.mjs";
import { tokenize } from "../scripts/protobuf-lex.mjs";

const schema = "crates/proto/schema/reallyme/mdoc/native/bridge/v1/native_bridge.proto";
const preamble = "// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited\n" +
  "// SPDX-License-Identifier: MIT OR Apache-2.0\n\n";
const marker = "// Begin schema-owned native error declarations.\n";

for (const [language, dir, header, body, owner] of [
  ["kt", "android", "package com.reallyme.mdoc", "public enum class ReaderNativeError { FAILED }\n" +
    "public object ReaderRequestEncoder { public fun encode() {} }\n", "private object"],
  ["swift", "swift", "import Darwin\nimport ReallyMeMdocReaderNative", "public enum ReaderNativeError { case failed }\n" +
    "public enum ReaderRequestEncoder { public static func encode() {} }\n", "enum"],
]) {
  const name = "ReaderRequestEncoder." + language;
  const path = "crates/mdoc-ffi/bindings/" + dir + "/" + name;
  const fragment = "scripts/native/" + name + ".inc";
  const prefix = preamble + header + "\n\n" + marker;
  const tail = "\n" + owner + " NativeReaderResponse {\n}\n";
  const file = prefix + body + tail;
  function inspect(source, declaration = body, generated = [fragment], tracked = [schema, path, fragment]) {
    const errors = [];
    const data = new Map([[path, source], [fragment, declaration]]);
    const result = readerBindings(new Set(tracked), new Set(generated), item => data.get(item), item => errors.push(item));
    return { errors, indices: result.get(path) };
  }

  test(language + " only credits declarations in an exact regenerated reader span", () => {
    const text = file + "public class Extra {}\n";
    const { errors, indices } = inspect(text);
    assert.deepEqual(errors, []);
    const tokens = tokenize(text, language, assert.fail);
    const recognized = tokens.filter((_, i) => indices.has(i));
    assert.equal(recognized.filter(token => token.value === "public").length, 3);
    assert.ok(recognized.every(token => token.line < prefix.split("\n").length + 2));
    assert.equal(inspect(file, body, []).indices, undefined);
    assert.equal(inspect(file, body, [path]).indices, undefined);
    for (const missing of [schema, path, fragment]) {
      const files = [schema, path, fragment].filter(item => item !== missing);
      assert.deepEqual(inspect(file, body, [fragment], files).errors, [path]);
    }
  });

  test(language + " rejects misplaced, incomplete or ambiguous reader fragments", () => {
    for (const source of [
      file.replace("encode()", "changed()"), file.replace(marker, marker + marker),
      file.replace(header, header + "\n#if OTHER"), file.replace(body, "/*" + body + "*/"),
      file.replace(body, body + body), file.replace(body, "@Hidden\n" + body),
      file.replace(owner + " NativeReaderResponse", "public class NativeReaderResponse"),
      file.replaceAll("\n", "\r\n"), file + tail, file.replace(body, ""),
    ]) assert.deepEqual(inspect(source), { errors: [path], indices: undefined });
    const open = body.replace("ReaderRequestEncoder {", "ReaderRequestEncoder { {");
    assert.deepEqual(inspect(prefix + open + tail + "}", open).errors, [path]);
  });
}
