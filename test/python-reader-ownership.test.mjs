// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { analyzeProtobufBindings } from "../scripts/protobuf-source.mjs";

const command = "scripts/inspect.py";
const entry = 'if __name__ == "__main__": raise SystemExit(main())';

const reader = "scripts/guarded.py";
const generated = `class Invalid(ValueError):
    pass

def read(raw: bytes) -> object:
    return load(raw)
`;
const wrapper = `import os
import guarded as verified

class InvalidInput(Exception):
    pass

def decode_json(raw: bytes, reason: str) -> object:
    try:
        return verified.read(raw)
    except verified.Invalid:
        raise InvalidInput(reason) from None

def main() -> int:
    if os.environ.get("INPUT"):
        decode_json(b"", "invalid")
    return 0

${entry}
`;

test("a verified reader can return unchanged through a private command's exception adapter", () => {
  function codecs(program, source = generated, verified = true, other = []) {
    const files = new Map([[command, program], [reader, source], ["model.proto", "message Document {}"], ...other]);
    const collector = createDiagnosticCollector();
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: name => files.get(name), collector, fail: () => {},
    }, new Set(verified ? [reader] : []));
    return collector.all().filter(d => d.file === command && d.rule === "CONTRACT-003");
  }
  assert.deepEqual(codecs(wrapper), []);
  const direct = wrapper.replace("import guarded as verified", "from guarded import Invalid, read")
    .replaceAll("verified.", "").replace("except Invalid:", "except Invalid as error:")
    .replace("InvalidInput(reason) from None", 'InvalidInput("bad") from error');
  assert.deepEqual(codecs(direct), []);
  const multi = wrapper.replace("    except verified.Invalid:", `    except verified.Depth:
        raise InvalidInput(f"{reason}_depth") from None
    except verified.Invalid:`);
  const limits = generated + "\nclass Depth(Invalid): pass\n";
  assert.deepEqual(codecs(multi, limits), []);
  assert.ok(codecs(multi, generated).length);
  assert.ok(codecs(multi.replace("{reason}", "{read(raw)}"), limits).length);
  for (const altered of [
    wrapper.replace("verified.read(raw)", "verified.read(raw[:])"),
    wrapper.replace("verified.read(raw)", "map_fields(verified.read(raw))"),
    wrapper.replace("verified.read(raw)", "verified.read(raw, extra)"),
    wrapper.replace("verified.Invalid", "ValueError"),
    wrapper.replace("raise InvalidInput(reason) from None", "return {}"),
    wrapper.replace("raise InvalidInput(reason) from None", "raise InvalidInput(raw) from None"),
    wrapper.replace("try:", "process(raw)\n    try:"),
    wrapper.replace("raw: bytes", "raw: str"),
    wrapper + "verified.read = local\n",
    wrapper + "other = verified\n",
    wrapper + "import guarded as other\nother.read = custom\n",
    wrapper + "sys.path.append(directory)\n",
    direct + "read = local\n",
    direct.replace("from guarded", "from alternate"),
    direct.replace("    return 0", "    return read"),
    wrapper.replace(entry, ""),
  ]) assert.ok(codecs(altered).length, altered);
  assert.ok(codecs(wrapper, generated, false).length);
  assert.ok(codecs(wrapper, generated.replace("raw: bytes", "raw: str")).length);
  assert.ok(codecs(wrapper, generated + "read = local\n").length);
  for (const other of [["nested/guarded.py", ""], ["scripts/guarded/__init__.py", ""],
    ["consumer.py", "from scripts.inspect import decode_json"], ["pyproject.toml", ""]]) {
    assert.ok(codecs(wrapper, generated, true, [other]).length, other[0]);
  }
});

const dependencies = `from dataclasses import dataclass
from typing import Any, Protocol

class Decoder(Protocol):
    def __call__(self, raw: bytes, reason: str) -> Any: ...

@dataclass(frozen=True, repr=False)
class Dependencies:
    decode_json: Decoder
`;
const consumer = `from contracts import Dependencies

def consume(deps: Dependencies):
    deps.decode_json(b"{}", "invalid")
`;
const callback = `from contracts import Dependencies
from typing import Any
import sink
` + wrapper.replace("-> object:", "-> Any:").replace('decode_json(b"", "invalid")',
  "sink.consume(Dependencies(decode_json=decode_json))");

test("a generated callback needs the exact protocol and a verified call through the recipient field", () => {
  const contract = "scripts/contracts.py";
  function check(program, receiver, types, outputs = [reader, contract]) {
    const files = new Map([[command, program], [reader, generated], ["model.proto", "message Document {}"],
      [contract, types], ["scripts/sink.py", receiver]]);
    const collector = createDiagnosticCollector();
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: name => files.get(name), collector, fail: () => {},
    }, new Set(outputs));
    const line = program.split("\n").findIndex(s => s.startsWith("def decode_json")) + 1;
    return collector.all().filter(d => d.file === command && d.line === line).map(d => d.rule).sort();
  }
  assert.deepEqual(check(callback, consumer, dependencies), []);
  const blocked = ["CONTRACT-002", "CONTRACT-003"];
  for (const code of [
    callback.replace("decode_json=decode_json", "other=decode_json"),
    callback.replace("sink.consume", "unverified"),
    callback.replace("sink.consume", "return sink.consume").replace("def main() -> int", "def main()"),
    callback.replace("verified.read(raw)", "verified.read(raw[:])"),
    callback + "exported = decode_json\n",
  ]) assert.deepEqual(check(code, consumer, dependencies), blocked);
  for (const source of [
    consumer + "    return deps\n",
    consumer + "    expose(deps.decode_json)\n",
    consumer + "    return deps.__dict__\n",
    consumer + "    return lambda: deps.decode_json(b'', 'later')\n",
    consumer.replace("deps.decode_json", "deps.other"),
    consumer.replace("deps: Dependencies", "deps: Other"),
  ]) assert.deepEqual(check(callback, source, dependencies), blocked);
  for (const types of [
    dependencies.replace("raw: bytes", "raw: str"),
    dependencies.replace("reason: str", "label: str"),
    dependencies.replace("decode_json: Decoder", "decode_json: Other"),
    dependencies.replace("frozen=True", "frozen=False"),
  ]) assert.deepEqual(check(callback, consumer, types), blocked);
  assert.deepEqual(check(callback, consumer, dependencies, [reader]), blocked);
  assert.deepEqual(check(callback, consumer, dependencies, [contract]), blocked);
});

const requestSignature = "request: urllib.request.Request, verify: bool, reason: str, statuses: frozenset[int] = frozenset()";
const requestTypes = `import urllib.request
from typing import Protocol
from dataclasses import dataclass

class Send(Protocol):
    def __call__(self, ${requestSignature}) -> bytes | None: ...

@dataclass(frozen=True, repr=False)
class Dependencies:
    send: Send
`;
const requestCommand = `import os
import urllib.request
from contracts import Dependencies
import sink

def send(${requestSignature}) -> bytes | None:
    return request.data

def main() -> int:
    if os.environ.get("INPUT"):
        sink.perform(send)
        sink.collect(Dependencies(send=send))
    return 0

${entry}
`;
const requestSink = `from contracts import Dependencies, Send

def perform(callback: Send):
    callback(request, True, "request")

def collect(deps: Dependencies):
    perform(deps.send)
    deps.send(request, True, "request")
`;

test("a transport callback must implement and stay inside its generated protocol", () => {
  const contract = "scripts/contracts.py";
  function check(program, receiver, types, outputs = [contract], other = []) {
    const files = new Map([[command, program], ["model.proto", "message Document {}"],
      [contract, types], ["scripts/sink.py", receiver], ...other]);
    const collector = createDiagnosticCollector();
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: name => files.get(name), collector, fail: () => {},
    }, new Set(outputs));
    return collector.all().filter(d => d.file === command);
  }
  assert.deepEqual(check(requestCommand, requestSink, requestTypes), []);
  const raw = requestCommand.replace("return request.data", "return json.loads(request.data)");
  assert.ok(check(raw, requestSink, requestTypes).some(d => d.rule === "CONTRACT-003"));
  function denied(program, receiver, types, outputs, other) {
    const line = program.split("\n").findIndex(s => s.startsWith("def send(")) + 1;
    assert.ok(check(program, receiver, types, outputs, other).some(d =>
      d.rule === "CONTRACT-002" && d.line === line), [program, receiver, types, other].join("\n"));
  }
  for (const source of [
    requestCommand.replace("reason: str", "message: str"),
    requestCommand.replace("= frozenset()", "= frozenset({500})"),
    requestCommand.replace("sink.perform(send)", "expose(send)"),
    requestCommand + "exported = send\n",
    requestCommand + "frozenset = alternate\n",
    requestCommand.replace("send=send", "other=send"),
  ]) denied(source, requestSink, requestTypes);
  for (const source of [
    requestSink.replace("callback: Send", "callback: Other"),
    requestSink.replace("perform(deps.send)", "alias = deps.send"),
    requestSink.replace("callback(request", "return callback\n    callback(request"),
    requestSink.replace("deps.send(request", "deps.send(*args, request"),
    requestSink + "    return deps\n",
    requestSink + "perform = replacement\n",
  ]) denied(requestCommand, source, requestTypes);
  for (const source of [
    requestTypes.replace("bytes | None", "bytes"),
    requestTypes.replace("send: Send", "send: Other"),
    requestTypes.replace("frozen=True", "frozen=False"),
    requestTypes.replace("import Protocol", "import Protocol as Other"),
  ]) denied(requestCommand, requestSink, source);
  denied(requestCommand, requestSink, requestTypes, []);
  for (const extra of [["urllib.py", ""], ["client.py", "from scripts.inspect import send"]]) {
    denied(requestCommand, requestSink, requestTypes, [contract], [extra]);
  }
});
