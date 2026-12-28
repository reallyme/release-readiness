// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { pythonScopes } from "../scripts/protobuf-package-surface.mjs";

const script = "scripts/check.py";
const exit = 'if __name__ == "__main__": raise SystemExit(main())';
function scopes(source, extra = [], invoked = false, inputs = [], generated = []) {
  const files = new Map([[script, source], ...extra]);
  const result = pythonScopes({ trackedFiles: new Set(files.keys()), readText: file => files.get(file) },
    new Set(), new Set(invoked ? [script] : []), new Set(inputs), new Set(generated));
  assert.equal(result.failure, undefined);
  return result.scopes;
}

function approved(source, declaration, extra = [], invoked = false) {
  const index = source.split("\n").findIndex(line => line.includes(declaration));
  assert.ok(index >= 0);
  return scopes(source, extra, invoked).get(script).implementation.has(index + 1);
}

const status = `import argparse
import subprocess
from enum import IntEnum

class State(IntEnum):
    """A local process disposition."""
    SUCCESS = 0
    FAILURE = 1

def verify(value: int) -> State:
    if subprocess.run(["check", str(value)]).returncode:
        return State.FAILURE
    return State.SUCCESS

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--count", type=int)
    args = parser.parse_args()
    raise SystemExit(verify(args.count))
`;

test("only the directly invoked process can own the complete set of integer exit statuses", () => {
  assert.ok(approved(status, "class State", [], true));
  assert.ok(!approved(status, "class State"));
  const bounded = status.replace("    FAILURE", "    BAD_INPUT = 2\n    FAILURE")
    .replace("    raise SystemExit", "    if not 1 <= args.count <= 20:\n        raise SystemExit(State.BAD_INPUT)\n    raise SystemExit");
  assert.ok(approved(bounded, "class State", [], true));
  for (const change of [
    status.replace("FAILURE = 1", "FAILURE = 0"),
    status.replace("FAILURE = 1", "FAILURE = 256"),
    status.replace("FAILURE = 1", "FAILURE = True"),
    status.replace("FAILURE = 1", "FAILURE = 1\n    UNKNOWN = 2"),
    status.replace("return State.SUCCESS", "return other"),
    status.replace("verify(args.count)", "export(verify(args.count))"),
    status.replace("subprocess.run", "remote.run"),
    status.replace("parser.parse_args()", "parser.parse_args(data)"),
    status + "result = State.FAILURE\n",
    status + "register(verify)\n",
    status + "SystemExit = send\n",
  ]) assert.ok(!approved(change, "class State", [], true), change);
  for (const extra of [["api.py", "from scripts.check import State"], ["enum.py", ""], ["setup.py", ""]]) {
    assert.ok(!approved(status, "class State", [extra], true));
  }
});

const fixtures = `from pathlib import Path
ROOT = Path(__file__).resolve().parents[1] / "vectors/sample"

def create(source, output) -> None:
    raw = (ROOT / source).read_bytes()
    (ROOT / output).write_bytes(raw)

if __name__ == "__main__":
    create("a.bin", "aa.bin")
    create("b.bin", "bb.bin")
`;

test("a fixture matrix must use literal filenames and the same local directory at both ends", () => {
  assert.ok(approved(fixtures, "def create"));
  for (const edited of [
    fixtures.replace("vectors/sample", "vectors/../sdk"),
    fixtures.replace('"a.bin"', "input()"),
    fixtures.replace("ROOT / output", "DEST / output"),
    fixtures.replace("raw =", "publish(output)\n    raw ="),
    fixtures + "publish(create)\n",
    fixtures.replace("    (ROOT / output)", "    output = '../file'\n    (ROOT / output)"),
  ]) assert.ok(!approved(edited, "def create"), edited);
  assert.ok(!approved(fixtures, "def create", [["api.py", "from scripts.check import create"]]));
});

const parser = `import argparse

class LocalParser(argparse.ArgumentParser):
    def error(self, message: str):
        raise ValueError("bad argument")

def parser():
    result = LocalParser()
    result.add_argument("--check")
    return result

def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    return 0

${exit}
`;

test("an injectable argument vector must reach one parser whose override raises", () => {
  assert.ok(approved(parser, "def error"));
  assert.ok(approved(parser, "def main"));
  for (const edited of [
    parser.replace("parse_args(argv)", "parse_args(other)"),
    parser.replace("parse_args(argv)", "parse_args(argv[:])"),
    parser.replace("return result", "return remote"),
    parser.replace("return result", "export(result)\n    return result"),
    parser.replace("result.add_argument", "result = fake\n    result.add_argument"),
    parser.replace("raise ValueError", "return ValueError"),
    parser.replace("return 0", "return args"),
    parser + "publish(parser)\n",
    parser + "publish(LocalParser)\n",
  ]) assert.ok(!approved(edited, "def error"), edited);
  assert.ok(!approved(parser, "def error", [["argparse.py", ""]]));
});

const facade = `import os, sys

def validate():
    if os.environ.get("INPUT"):
        raise ValueError("invalid input")

def main() -> int:
    try:
        validate()
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1
    return 0

${exit}
`;

test("stderr and a direct call to a private environment validator establish a command", () => {
  assert.ok(approved(facade, "def validate"));
  for (const edit of [
    facade.replace("os.environ", "request"),
    facade.replace("sys.stderr", "stream"),
    facade.replace("validate():", "validate(payload):"),
    facade + "export = validate\n",
  ]) assert.ok(!approved(edit, "def validate"), edit);
  assert.ok(!approved(facade, "def validate", [["client.py", "import scripts.check"]]));
});

const fixture = `import json
import unittest

def payload():
    return json.dumps({"example": 3}).encode("ascii")

class PayloadTest(unittest.TestCase):
    def test_read(self):
        self.assertEqual(read(payload()), 3)
`;

test("direct unittest-only input bytes do not authorize escaped or unrelated JSON operations", () => {
  const file = "scripts/test_payload.py";
  function quotes(source, extra = []) {
    return scopes("", [[file, source], ...extra]).get(file).quotes;
  }
  assert.deepEqual([...quotes(fixture)], [fixture.indexOf("dumps")]);
  for (const edited of [
    fixture + "export = payload\n",
    fixture + "read(payload())\n",
    fixture.replace("payload()", "payload(data=other)").replace("dumps({", "dumps(transform({").replace("3})", "3}))"),
    fixture.replace("return json", "send(json").replace('encode("ascii")', 'encode("ascii"))'),
    fixture.replace("test_read", "read_fixture"),
  ]) assert.equal(quotes(edited).size, 0);
  assert.equal(quotes(fixture, [["client.py", "import test_payload"]]).size, 0);
});

const toolState = `import signal

class State:
    def update(self, value):
        self.value = value
        return self.value

def refresh(state: State):
    state.update("ready")

def process(state: State):
    refresh(state)

def main() -> int:
    state = State()
    def cancel(signum: int, frame: object) -> None:
        state.stop = True
    signal.signal(signal.SIGINT, cancel)
    signal.signal(signal.SIGTERM, cancel)
    while not state.stop:
        process(state)
    return 0

${exit}
`;

test("an exact local receiver can traverse private calls but cannot escape or be substituted", () => {
  assert.ok(approved(toolState, "def update"));
  for (const edited of [
    toolState.replace("    state.update", "    state = replacement\n    state.update"),
    toolState.replace("    refresh(state)", "    refresh(other)"),
    toolState.replace("    refresh(state)", "    publish(state)\n    refresh(state)"),
    toolState.replace("def process(state: State)", "def process(state: Other)"),
    toolState + "publish(refresh)\n",
    toolState + "refresh(unrelated)\n",
  ]) assert.ok(!approved(edited, "def update"), edited);
});

const descriptorReader = `import json

def read_descriptor(stream):
    raw = stream.read(MAX_DESCRIPTOR_BYTES + 1)
    if len(raw) > MAX_DESCRIPTOR_BYTES:
        raise ValueError
    try:
        descriptor = json.loads(raw.decode("utf-8"), object_pairs_hook=unique, parse_constant=reject)
    except json.JSONDecodeError:
        raise ValueError
    if not isinstance(descriptor, dict) or set(descriptor) != {"file"}:
        raise ValueError
    files = descriptor["file"]
    if not isinstance(files, list) or not files:
        raise ValueError
    return descriptor

def load_descriptor(path):
    with path.open("rb") as stream:
        return read_descriptor(stream)
`;
const reader = "scripts/reader.py";
const descriptor = `import subprocess
from dataclasses import dataclass
from reader import load_descriptor

def read_descriptor(path):
    try:
        return load_descriptor(path)
    except ValueError:
        raise RuntimeError

@dataclass(frozen=True)
class EnumIndex:
    name: str

@dataclass(frozen=True)
class MessageIndex:
    name: str

@dataclass(frozen=True)
class CompilerContract:
    enums: tuple[EnumIndex, ...]
    messages: tuple[MessageIndex, ...]

def index(descriptor) -> CompilerContract:
    files = [f for f in descriptor["file"] if isinstance(f, dict) and f.get("name") == SCHEMA]
    require(len(files) == 1 and files[0].get("package") == PACKAGE)
    source = files[0]
    enums = source.get("enumType", [])
    messages = source.get("messageType", [])
    names = []
    for item in enums:
        names.append(EnumIndex(item["name"]))
    plans = []
    for item in messages:
        plans.append(MessageIndex(item["name"]))
    return CompilerContract(tuple(names), tuple(plans))

def emit(contract: CompilerContract):
    check(contract.enums)
    check(contract.messages)

def main() -> int:
    subprocess.run(["buf", "build", "--as-file-descriptor-set", "-o", output], check=True)
    emit(index(read_descriptor(output)))
    return 0

${exit}
`;

test("a bounded Buf reader needs a reviewed private caller even when no inventory is emitted", () => {
  // A command can reach the reader through a second reviewed module.
  // A direct import already has a separate generator proof.
  const bridge = "scripts/projection.py";
  const entry = descriptor.replace(/from reader import[\s\S]+?(?=@dataclass)/u,
    "from projection import read_descriptor\n\n");
  const projection = descriptor.slice(descriptor.indexOf("from reader"), descriptor.indexOf("@dataclass"));
  const reviewed = [script, bridge, reader];
  function proven(source = descriptorReader, inputs = reviewed, extra = [], command = projection) {
    const helpers = [[reader, source], [bridge, command], ...extra];
    const result = scopes(entry, helpers, true, inputs).get(reader);
    return result.quotes.has(source.indexOf("loads")) && result.quotes.has(source.indexOf("json"));
  }
  assert.ok(proven());
  for (const inputs of [[], [reader], [bridge], [script, reader], [script, bridge]]) assert.ok(!proven(descriptorReader, inputs));
  for (const change of [
    descriptorReader.replace("stream.read(MAX_DESCRIPTOR_BYTES + 1)", "stream.read()"),
    descriptorReader.replace("len(raw)", "len(other)"),
    descriptorReader.replace("not files", "not descriptor"),
    descriptorReader.replace("path.open", "incoming.open"),
    descriptorReader + "json.loads(untrusted)\n",
  ]) assert.ok(!proven(change), change);
  assert.ok(!proven(descriptorReader, reviewed, [["json.py", "def loads(value): return value"]]));
  assert.ok(!proven(descriptorReader, reviewed, [["api.py", "from scripts.reader import read_descriptor"]]));
  assert.ok(!proven(descriptorReader, reviewed, [], projection.replace("return load_descriptor(path)", "return request()")));
});

test("a private compiler index must come from two typed descriptor collections in a reviewed generator", () => {
  function proven(text, inputs = [script, reader], extra = [], source = descriptorReader) {
    const line = text.split("\n").findIndex(s => s.includes("class CompilerContract")) + 1;
    return scopes(text, [[reader, source], ...extra], true, inputs).get(script).managed.has(line);
  }
  assert.ok(proven(descriptor));
  assert.ok(!proven(descriptor, []));
  assert.ok(!proven(descriptor, [script]));
  assert.ok(!proven(descriptor, [reader]));
  assert.ok(!proven(descriptor, [script, reader], [["api.py", "from scripts.check import CompilerContract"]]));
  assert.ok(!proven(descriptor, [script, reader], [], descriptorReader.replace("stream.read(MAX_DESCRIPTOR_BYTES + 1)", "stream.read()")));
  for (const change of [
    descriptor.replace("frozen=True", "frozen=False"),
    descriptor.replace("tuple[MessageIndex", "tuple[EnumIndex"),
    descriptor.replace("tuple(names)", "tuple(plans)"),
    descriptor.replace("messages = source.get", "messages = caller.get"),
    descriptor.replace("plans = []", "plans = incoming()"),
    descriptor.replace("plans = []", "plans = []\n    send(plans)"),
    descriptor.replace("return CompilerContract", "if error: return other\n    return CompilerContract"),
    descriptor.replace("read_descriptor(output)", "payload"),
    descriptor.replace("return load_descriptor(path)", "return get_external(path)"),
    descriptor.replace("--as-file-descriptor-set", "--other"),
    descriptor + "publish(index)\n",
    descriptor + "publish(CompilerContract)\n",
  ]) assert.ok(!proven(change), change);
});

const compiler = `import subprocess
import json

def compile(build_directory):
    command = ["cargo", f"+{toolchain}", "test", "--no-run", "--locked", "--target-dir", str(build_directory),
               "--config", f"build.build-dir={json.dumps(str(build_directory), ensure_ascii=False)}"]
    if offline:
        command.append("--offline")
    subprocess.run(command, check=True)

def main() -> int:
    compile(workspace)
    return 0

${exit}
`;

test("a TOML-quoted Cargo build directory must flow exclusively to the checked build command", () => {
  function proven(text) {
    return scopes(text, [], true).get(script).quotes.has(text.indexOf("dumps"));
  }
  assert.ok(proven(compiler));
  for (const edit of [
    compiler.replace('"+{toolchain}"', '"+{other}"'),
    compiler.replace('"cargo"', '"send"'),
    compiler.replace('"--locked"', '"--offline"'),
    compiler.replace('str(build_directory), ensure', 'payload, ensure'),
    compiler.replace('check=True', 'shell=True, check=True'),
    compiler.replace('    subprocess.run(command', '    expose(command)\n    subprocess.run(command'),
    compiler.replace('    subprocess.run(command', '    command = other\n    subprocess.run(command'),
    compiler.replace('command.append("--offline")', 'command.append(data)'),
    compiler + "import subprocess as json\n",
  ]) assert.ok(!proven(edit), edit);
});

const graph = `import hashlib
import json

def digest(metadata, build_context):
    packages = metadata["packages"]
    resolve = metadata.get("resolve")
    registry = collect(packages)
    nodes = collect(resolve)
    value = {"packages": registry, "resolve": sorted(nodes), "build_context": build_context}
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode('ascii')).hexdigest()

def main() -> int:
    verify(digest(metadata, context))
    return 0

${exit}
`;

test("a graph fingerprint must be consumed directly by the hash with no additional serializer", () => {
  function approvedQuotes(text) {
    return scopes(text, [], true).get(script).quotes;
  }
  assert.deepEqual([...approvedQuotes(graph)], [graph.indexOf("dumps")]);
  const mixed = graph.replace("    verify", "    send(json.dumps(value))\n    verify");
  assert.deepEqual([...approvedQuotes(mixed)], [mixed.indexOf("dumps")]);
  for (const edit of [
    graph.replace("sort_keys=True", "default=custom"),
    graph.replace('resolve = metadata', 'resolve = input'),
    graph.replace('return hashlib', 'value = payload\n    return hashlib'),
    graph.replace('hashlib.sha256', 'forward'),
    graph.replace('json.dumps(value', 'json.dumps(other'),
    graph.replace(').hexdigest()', ')'),
  ]) assert.equal(approvedQuotes(edit).size, 0, edit);
});

const nativePath = "scripts/probes.native-api.json";
const writer = `import subprocess
import tempfile
import json
from pathlib import Path
from reader import load_descriptor

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = Path("${nativePath}")

def render(descriptor):
    items = declarations(descriptor["file"])
    inventory = {"version": 1, "schema": SCHEMA, "root": "src/lib.rs", "items": items}
    return (json.dumps(inventory, indent=2) + "\\n").encode()

def check(descriptor, write):
    files = load_descriptor(descriptor)
    outputs = {OUTPUT: render(files)}
    for relative, content in outputs.items():
        if write:
            (ROOT / relative).write_bytes(content)
        else:
            require((ROOT / relative).read_bytes() == content)

def main() -> int:
    with tempfile.TemporaryDirectory() as temporary:
        descriptor = Path(temporary) / "schema.json"
        subprocess.run(["buf", "build", "--as-file-descriptor-set", "-o", str(descriptor)], check=True)
        check(descriptor, True)
    return 0

${exit}
`;

test("inventory bytes require a reviewed descriptor reader, exact write and comparison, and authenticated destination", () => {
  function proven(text, inputs = [script, reader], outputs = [nativePath], read = descriptorReader) {
    return scopes(text, [[reader, read]], true, inputs, outputs).get(script).quotes.has(text.indexOf("dumps"));
  }
  assert.ok(proven(writer));
  assert.ok(!proven(writer, [reader]));
  assert.ok(!proven(writer, [script]));
  assert.ok(!proven(writer, [script, reader], []));
  assert.ok(!proven(writer, [script, reader], [nativePath], descriptorReader.replace("if len(raw)", "if len(other)")));
  for (const edit of [
    writer.replace('"version": 1', '"version": 2'),
    writer.replace('"items": items', '"items": items, "wire": items'),
    writer.replace('descriptor["file"]', "value"),
    writer.replace("load_descriptor(descriptor)", "request()"),
    writer.replace(nativePath, "scripts/other.native-api.json"),
    writer.replace("render(files)", "render(payload)"),
    writer.replace("write_bytes(content)", "write_bytes(other)"),
    writer.replace("== content", "!= content"),
    writer.replace("    return (json.dumps", "    send(inventory)\n    return (json.dumps"),
    writer + "send(render(files))\n",
  ]) assert.ok(!proven(edit), edit);
});
