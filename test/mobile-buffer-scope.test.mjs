// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import { checkBindings } from "./source-fixtures.mjs";
import assert from "node:assert/strict";

test("response buffer callbacks do not own a model and cannot hide one", () => {
  const swift = `enum NativeResponse {
    static func read<T>(_ handle: Int64, using read: (UnsafeBufferPointer<UInt8>) -> T) throws(BufferError) -> T {
      defer { release(handle) }
      return try withBuffer(handle, read)
    }
  }`;
  const kotlin = `private object NativeResponse {
    private val available: Boolean by lazy { loadLibrary() }
    fun <T> read(start: () -> Long, read: (ByteArray) -> T,): T {
      val handle = native(start)
      try { return read(getBuffer(handle)) } finally { release(handle) }
    }
    private fun release(handle: Long) { freeBuffer(handle) }
    private fun native(call: () -> Long): Long = try { call() } catch (_: UnsatisfiedLinkError) { fail() }
  }`;
  const scan = (ext, text, proto = "message Other {}") => {
    const files = new Map([["example.proto", proto], ["bindings/Buffer." + ext, text]]);
    const messages = [];
    checkBindings({ trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: msg => messages.push(msg) });
    return messages.join("\n");
  };
  for (const [ext, source] of [["swift", swift], ["kt", kotlin]]) {
    assert.doesNotMatch(scan(ext, source), /duplicate or handwritten contract/u);
    assert.match(scan(ext, source, "message NativeResponse {}"), /duplicate or handwritten contract/u);
    assert.match(scan(ext, source.replace("NativeResponse {", "NativeResponse : Codable {")), /duplicate or handwritten contract/u);
  }
  for (const changed of [
    "public " + swift,
    swift.replace("static func", "case bytes([UInt8])\nstatic func"),
    swift.replace("static func", "static var payload: [UInt8] = []\nstatic func"),
    swift.replace("static func", "static func save() {}\nstatic func"),
    swift.replace("UnsafeBufferPointer", "Array"),
  ]) assert.match(scan("swift", changed), /duplicate or handwritten contract/u);
  for (const changed of [
    kotlin.replace("private object", "object"),
    kotlin.replace("private val", "val"),
    kotlin.replace("Boolean", "ByteArray"),
    kotlin.replace("fun <T>", "private val bytes = byteArrayOf()\nfun <T>"),
  ]) assert.match(scan("kt", changed), /duplicate or handwritten contract/u);
  assert.match(scan("swift", swift.replace("release(handle)", "JSONDecoder()")), /JSON/u);
  assert.match(scan("kt", kotlin.replace("freeBuffer(handle)", "JSONObject()")), /JSON/u);
});
