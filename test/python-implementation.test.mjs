// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { pythonScopes } from "../scripts/protobuf-package-surface.mjs";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";

function pythonFindings(source, extra = []) {
  const files = new Map([["service.proto", "message StorePolicy { string key = 1; }"], ["check.py", source],
    [".github/workflows/verify.yml", "jobs:\n  checks:\n    steps:\n      - run: python3 check.py\n"], ...extra]);
  const collector = createDiagnosticCollector();
  assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: key => files.get(key), collector, fail: () => {} });
  return collector.all();
}

function pythonTool(source, extra = []) {
  return pythonFindings(source, extra).filter(d => d.file === "check.py").map(d => d.rule);
}

test("bounded decimal regexes require a direct standard-library pattern argument", () => {
  const pattern = 'r"[1-9][0-9]{0,19}"';
  const source = "import re\nvalid = re.fullmatch(" + pattern + ", str(seconds))\n";
  assert.deepEqual(pythonTool(source), []);
  assert.deepEqual(pythonTool('import re\ncompiled = re.compile(r"[0-9]{2,4}")'), []);
  for (const bad of [
    source.replace("re.fullmatch", "consume"),
    source.replace("valid =", "re.fullmatch = consume\nvalid ="),
    source.replace("valid =", "from other import *\nvalid ="),
    source.replace(pattern, 'r"[1,2]"'),
    source.replace(pattern + ", str(seconds)", '"prefix", ' + pattern),
    source + "payload = json.dumps(seconds)",
  ]) assert.ok(pythonTool(bad).includes("CONTRACT-003"), bad);
  for (const shadow of ["re.py", "re/__init__.py"]) {
    assert.ok(pythonTool(source, [[shadow, ""]]).includes("CONTRACT-003"), shadow);
  }
});

test("missing Python analysis groups API candidates without concealing independent contract checks", () => {
  const previous = process.env.PATH;
  try {
    process.env.PATH = "";
    const issues = pythonFindings("def main(): pass\nclass StorePolicy: pass\nwire = json.dumps(data)",
      [["helper.py", "def helper(): pass"], ["client.ts", "export function send() {}"]]);
    const evidence = issues.filter(d => d.rule === "EVIDENCE-004");
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].severity, "error");
    assert.equal(evidence[0].classification, "insufficient-verification-evidence");
    assert.match(evidence[0].message, /Python 3.*PATH/u);
    assert.deepEqual(evidence[0].relatedLocations.map(({ file, line }) => [file, line]),
      [["check.py", 1], ["check.py", 2], ["helper.py", 1]]);
    assert.deepEqual(issues.filter(d => d.rule === "CONTRACT-002").map(d => d.file), ["client.ts"]);
    for (const rule of ["CONTRACT-001", "CONTRACT-003"]) {
      assert.ok(issues.some(d => d.rule === rule && d.classification === "policy-violation"));
    }
    assert.deepEqual(pythonTool("pass"), ["EVIDENCE-004"]);
  } finally {
    process.env.PATH = previous;
  }
});

test("an unreadable Python consumer invalidates the graph and identifies the failing input", () => {
  const main = 'def main() -> int: return 0\nif __name__ == "__main__": raise SystemExit(main())';
  assert.deepEqual(pythonFindings(main, [["other.py", "pass"]]), []);
  const issues = pythonFindings(main, [["other.py", "x = "]]);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].file, "other.py");
  assert.equal(issues[0].rule, "EVIDENCE-004");
  assert.match(issues[0].message, /could not parse/u);
  assert.equal(issues[0].relatedLocations[0].file, "check.py");
});

test("a timeout or malformed Python response cannot grant partial implementation evidence", t => {
  const valid = [[], [1], [], [], [], [], [], []];
  const partial = JSON.stringify([valid, [[], [0], [], [], [], [], [], []]]);
  const foreign = JSON.stringify([valid, [[], [], [], [], [], [], [[1, "field"]], []]]);
  const invalidCopy = JSON.stringify([valid, [[], [], [], [], [], [], [], [[0, "input.rs"]]]]);
  const spawn = childProcess.spawnSync;
  let response;
  const stub = t.mock.method(childProcess, "spawnSync", (tool, args, options) =>
    tool === "python3" ? response : spawn(tool, args, options));
  try {
    syncBuiltinESMExports();
    for (const [result, message] of [
      [{ status: null, error: { code: "ETIMEDOUT" } }, /timed out/u],
      [{ status: 1, stderr: "private context" }, /analyzer failed/u],
      [{ status: 0, stdout: "{" }, /Invalid Python analyzer response/u],
      [{ status: 0, stdout: partial }, /Invalid Python analyzer response/u],
      [{ status: 0, stdout: foreign }, /Invalid Python analyzer response/u],
      [{ status: 0, stdout: invalidCopy }, /Invalid Python analyzer response/u],
    ]) {
      response = result;
      const issues = pythonFindings("def first(): pass", [["other.py", "def last(): pass"]]);
      assert.equal(issues.length, 1);
      assert.equal(issues[0].rule, "EVIDENCE-004");
      assert.equal(issues[0].relatedLocations.length, 2);
      assert.match(issues[0].message, message);
      assert.doesNotMatch(issues[0].message, /private context/u);
    }
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});

const operationSchema = `message Job { string task_id = 1; }
message Result { int32 status = 1; }
service Queue { rpc Count(Job) returns (Result); }`;

function operations(program, schema = operationSchema, extra = []) {
  return pythonFindings(program, [["service.proto", schema], ...extra])
    .filter(d => d.file === "check.py" && d.message.includes("parallel protobuf operation"));
}

test("only a closed calculation with distinct inputs disambiguates a command's RPC name", () => {
  const program = `def scale(x, y):
    return max(x * y, 0)
def count(rows, width):
    return scale(rows, width) + 1
if __name__ == "__main__":
    print(count(2, 3))
    raise SystemExit(0)
`;
  assert.deepEqual(pythonFindings(program, [["service.proto", operationSchema]]), []);
  for (const source of [
    program.replace("max", "external"), program.replace("rows, width) +", "rows, width) + item.offset +"),
    program.replace("x * y", "x[0] * y"), program.replace("2, 3", "task_id, 3"),
    program.replace("2, 3", '"id", 3'), program.replace("x * y", "count(x, y) * y"),
    program.replace("x * y", "x * y + global_size"), program.replace("def scale", "max = external\ndef scale"),
    program.replace("def count", "@register\ndef count"), program.replace("rows, width):", "rows, width=1):"),
    program.replace("print(count", "register(count)\n    print(count"), program + "alias = count\n",
    program + 'register(globals()["count"])\n',
    program.replace("print(count(2, 3))", "print(count(request, context))\n    print(count(*args))"),
    program.replace("2, 3", "Job(), 3"), program.replace("rows, width):", "rows, width) -> Result:"),
    program.replaceAll("rows", "taskId"), program.replaceAll("rows", "job"),
    program.replace("x * y", "x * y + (lambda: publish())"),
  ]) {
    const findings = operations(source);
    assert.equal(findings.length, 1, source);
    assert.equal(findings[0].rule, "EVIDENCE-004", source);
    assert.equal(findings[0].severity, "error");
  }
  for (const schema of [
    operationSchema.replace("task_id", "rows"), operationSchema.replace("Job)", "Missing)"),
    operationSchema.replace("string task_id = 1;", ""), operationSchema + " message Job { int32 id = 1; }",
    operationSchema.replace("task_id = 1;", "task_id = 1; oneof item { int32 rows = 2; }"),
    operationSchema + " message Args { int32 width = 1; } service Other { rpc Count(Args) returns (Result); }",
  ]) assert.equal(operations(program, schema)[0]?.rule, "EVIDENCE-004", schema);
  for (const consumer of [["pyproject.toml", ""], ["consumer.py", "from check import count"],
    [".github/workflows/verify.yml", ""]]) {
    assert.equal(operations(program, operationSchema, [consumer])[0]?.rule, "EVIDENCE-004", consumer[0]);
  }
  const typed = program.replace("rows, width):", "rows: pb.Job, width):");
  assert.equal(operations(typed)[0]?.rule, "CONTRACT-001");
  const codec = program + "payload = json.dumps({})\nclass Job: pass\n";
  const rules = pythonTool(codec, [["service.proto", operationSchema]]);
  for (const rule of ["CONTRACT-003", "CONTRACT-001"]) assert.ok(rules.includes(rule));
});

test("a batch worker needs local dictionary entries, exclusive dispatch and status results", () => {
  const program = `from concurrent.futures import ThreadPoolExecutor
def entries():
    rows = {}
    rows["local"] = 1
    return rows
def count(item):
    key, value = item
    if not value:
        return ("missing", key)
    return ("ok", (key, value))
if __name__ == "__main__":
    rows_by_id = entries()
    with ThreadPoolExecutor() as pool:
        results = list(pool.map(count, rows_by_id.items()))
    print(results)
    raise SystemExit(0)
`;
  const suite = ["test_local.py", `import check
def test_count():
    assert check.count(("local", 1))[0] == "ok"
`];
  assert.deepEqual(pythonFindings(program, [["service.proto", operationSchema], suite]), []);
  assert.deepEqual(operations(program.replace("rows_by_id.items()", "entries().items()")), []);
  for (const source of [
    program.replace("entries()\n    with", "request\n    with"),
    program.replace("rows = {}", "rows = external()"),
    program.replace("return rows", "if hidden: return request\n    return rows"),
    program.replace("return rows", "rows = other\n    return rows"),
    program.replace("with Thread", "rows_by_id = other\n    with Thread"),
    program.replace("rows_by_id.items()", "rows_by_id.values()"),
    program.replace("concurrent.futures", "custom"), program.replace("pool.map", "server.map"),
    program.replace("pool.map(count,", "pool.map(count, other,"),
    program.replace("print(results)", "print(count(other))"), program + "register(count)\n",
    program.replace("key, value = item", "key, value = item\n    send(item)"),
    program.replace("key, value = item", "record.key, value = item"),
    program.replace("key, value = item", "key, *value = item"),
    program.replace('("missing", key)', '("missing", key, value)'),
    program.replace('("missing", key)', "response"),
    program.replace('("missing", key)', '("missing", Result())'),
    program.replace('("missing", key)', '("missing", task_id)'),
    program.replace("if not value:", "if not value.task_id:"),
    program.replace("if not value:", 'if not value["task_id"]:'),
    program + 'from builtins import globals as names\nregister(names()["count"])\n',
    program.replace("if not value:", "if not Job(value):"),
    program.replace("def count(item)", "def count(item: Unknown)"),
  ]) assert.equal(operations(source)[0]?.rule, "EVIDENCE-004", source);
  for (const other of [["consumer.py", "import check"], ["concurrent/futures.py", "pass"],
    ["api.py", "from check import count as callback"]]) {
    assert.equal(operations(program, operationSchema, [suite, other])[0]?.rule, "EVIDENCE-004", other[0]);
  }
  assert.equal(operations(program.replace("def count(item)", "def count(item: Job)"))[0]?.rule, "CONTRACT-001");
  assert.ok(pythonTool(program.replace("if not value:", "if not json.loads(value):"),
    [["service.proto", operationSchema]]).includes("CONTRACT-003"));
});

test("a path quoted only for terminal reporting cannot be a returned or registered payload", () => {
  const program = `import json
import os
import sys
def main() -> int: return 0
if __name__ == "__main__":
    try:
        sys.exit(main())
    except OSError as error:
        detail = "" if error.path is None else ": " + json.dumps(os.fsdecode(error.path))
        sys.stderr.write("failure" + detail + "\\n")
        sys.exit(1)
`;
  const codec = source => pythonTool(source).includes("CONTRACT-003");
  assert.equal(codec(program), false);
  for (const invalid of [
    program.replace("stderr", "stdout"), program.replace("os.fsdecode(error.path)", "error.payload"),
    program.replace("sys.exit(1)", "send(detail)"), program + "\nsend(detail)",
    program.replace("import os", "import client as os"), program + "\nsys.stderr.write = send",
  ]) assert.ok(codec(invalid), invalid);
});

test("a temporary context manager still requires independent contract ownership checks", () => {
  const program = `import tempfile
class LocalPolicy:
    def __enter__(self):
        self.temp = tempfile.TemporaryDirectory()
        return self
    def __exit__(self, *_): self.temp.cleanup()
def main() -> int:
    with LocalPolicy() as local:
        pass
    return 0
if __name__ == "__main__": raise SystemExit(main())
`;
  const contract = (source, extras) => pythonTool(source, extras).includes("CONTRACT-001");
  assert.equal(contract(program), false);
  assert.ok(contract(program.replaceAll("LocalPolicy", "StorePolicy")));
  assert.ok(contract(program.replace("self.temp.cleanup", "self.other.cleanup")));
  assert.ok(contract(program.replace("return self", "if flag: return other\n        return self")));
  assert.ok(contract(program.replace("import tempfile", "import other as tempfile")));
  assert.ok(contract(program + "\nexported = LocalPolicy()"));
  assert.ok(contract(program, [["app.py", "from check import LocalPolicy"]]));
});

test("a later loop can overwrite a local function only after evaluating its input", () => {
  const program = `def main() -> int:
    for row in rows:
        def field(): return row
        field()
    for item in data:
        field = item
        inspect(field)
    return 0
if __name__ == "__main__": raise SystemExit(main())
`;
  assert.deepEqual(pythonTool(program), []);
  assert.ok(pythonTool(program.replace("field = item", "field = save(field)")).length);
  assert.ok(pythonTool(program.replace("in data", "in register(field)")).length);
});

const command = body => `def main() -> int:
    ${body}
    return 0
if __name__ == "__main__": raise SystemExit(main())
`;

test("a private member must resolve through an actual, stable receiver", () => {
  const body = `from dataclasses import dataclass
@dataclass
class Totals:
    rows: int = 0
    def update(self, size): self.rows += size
class Audit:
    def __init__(self):
        self.totals = Totals()
    def run(self): self.totals.update(1)
` + command("Audit().run()");
  assert.deepEqual(pythonTool(body), []);
  for (const invalid of [
    body.replace("self.totals.update", "client.update"),
    body.replace("self.totals.update", "self.totals = client; self.totals.update"),
    body.replace("def run(self)", "def unused(self)").replace(".run()", ""),
    body.replace("int = 0", "int = supplied"), body.replace("rows += size", "rows = size"),
    body.replace("self.totals.update(1)", "register(self.totals.update); self.totals.update(1)"),
    body.replace("self.rows += size", "self.rows += size; log(json.dumps(size))"),
  ]) assert.ok(pythonTool(invalid).length, invalid);
  assert.ok(pythonTool(body, [["client.py", "from check import Totals"]]).length);
});

test("computed dataclass properties and class calls require unshadowed, private bindings", () => {
  const body = `from dataclasses import dataclass
@dataclass(frozen=True)
class Span:
    width: int
    @property
    def last(self): return self.width - 1
    @classmethod
    def start(cls, n): return cls(n)
` + command("print(Span.start(2).last)");
  assert.deepEqual(pythonTool(body), []);
  for (const invalid of [
    body.replace("self.width - 1", "request.width - 1"),
    body.replace("self.width - 1", "self.width - helper()"),
    "property = expose\n" + body, "classmethod = expose\n" + body,
    body.replace("Span.start(2)", "Span(2)"), body.replace("Span.start(2)", "register(Span.start)"),
    body.replaceAll("Span", "StorePolicy"), body.replace("print(Span", "register(Span); print(Span"),
  ]) assert.ok(pythonTool(invalid).length, invalid);
});

test("archive callbacks must be implementations of a real standard-library reader", () => {
  const body = `import tarfile
class Reader(tarfile.TarInfo):
    @classmethod
    def frombuf(cls, buf, encoding, errors):
        return super().frombuf(buf, encoding, errors)
` + command('tarfile.open("file.tar", tarinfo=Reader)');
  assert.deepEqual(pythonTool(body), []);
  for (const invalid of [
    body.replace("tarinfo=", "custom="), body.replace("tarfile.open", "remote.open"),
    body.replaceAll("frombuf", "get_event"), body.replace("super()", "custom()"),
    body.replace("tarfile.TarInfo", "Custom"), body.replace("classmethod", "publish"),
    body + "\nregister(Reader)", body.replace("import tarfile", "import proxy as tarfile"),
    body.replace("return super()", "decode = json.loads(buf); return super()"),
  ]) assert.ok(pythonTool(invalid).length, invalid);
  assert.ok(pythonTool(body, [["tarfile.py", "pass"]]).length);
  assert.ok(pythonTool(body, [["api.py", "from check import Reader"]]).length);
});

test("dispatch through self follows a stable, closed helper parameter", () => {
  const body = `class Worker:
    def run(self):
        from driver import dispatch
        return dispatch(self)
    def finish(self): return 0
` + command("Worker().run()");
  const scan = (helper, source = body, extra = []) => pythonTool(source, [["driver.py", helper], ...extra]);
  const direct = "def dispatch(value): return value.finish()";
  assert.deepEqual(scan(direct), []);
  assert.ok(scan("def dispatch(value): value = other; return value.finish()").length);
  assert.ok(scan("def dispatch(value): return other.finish()").length);
  assert.deepEqual(scan("def dispatch(value): value.ready = True; return value.finish()"), []);
  assert.ok(scan("def dispatch(value): value.finish = stub; return value.finish()").length);
  assert.ok(scan('def dispatch(value): setattr(value, "finish", stub); return value.finish()').length);
  assert.ok(scan(direct, body.replace("return dispatch", "self = other; return dispatch")).length);
  assert.ok(scan(direct, body.replace("return dispatch", "dispatch = user; return dispatch")).length);
  assert.ok(scan(direct, body.replace("return 0", "return json.dumps(self)")).length);
  assert.ok(scan(direct, body, [["other.py", "from driver import dispatch"]]).length);
});

test("temporary build configuration is distinct from a manifest or an input parser", () => {
  const program = String.raw`import json
import re
import subprocess
import tempfile
from pathlib import Path
ROOT = Path(__file__).resolve().parents[0]
def run(args, directory):
    subprocess.run(args, cwd=directory, check=True)
def main() -> int:
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        (work / "src").mkdir()
        (work / "Cargo.toml").write_text('[package]\nname="test"\nversion="0.0.0"\npublish=false\n[workspace]\n')
        fixture = (ROOT / "input.rs").read_text()
        (work / "src/lib.rs").write_text(fixture)
        run(["cargo", "build", "--offline"], work)
        (work / "pkg").mkdir()
        (work / "pkg/package.json").write_text('{"type":"module"}\n')
        config = (ROOT / "build.mjs").read_text()
        captured = re.search(r"const TOOL_VERSION = (\[[\d, ]+\]);", config)
        expected = ".".join(str(n) for n in json.loads(captured[1]))
    return 0
if __name__ == "__main__": raise SystemExit(main())
`;
  const scan = body => pythonTool(body, [["input.rs", "fn run() {}"], ["build.mjs", "const TOOL_VERSION = [1, 2];"]])
    .filter(rule => rule === "CONTRACT-003").length;
  assert.equal(scan(program), 0);
  assert.equal(scan(program + "print(json.dumps(payload))\n"), 1);
  for (const invalid of [
    program.replace("publish=false", "publish=true"), program.replace("Path(temp)", "ROOT"),
    program.replace("pkg/package.json", "../package.json"), program.replace("pkg/package.json", "result.json"),
    program.replace('{"type"', '{"name":"publish","type"'), program.replace("build.mjs", "payload.json"),
    program.replace("[\\d, ]+", ".*"), program.replace("captured[1]", "captured[0]"),
    program.replace("captured = re.search", "if False: captured = re.search"),
    program.replace("expected =", "captured = data\n        expected ="),
    program.replace('expected = ".".join(str(n) for n in json.loads(captured[1]))', "send(json.loads(captured[1]))"),
    program.replace("import re", "import client as re"),
  ]) assert.ok(scan(invalid) > 0, invalid);
});

test("context receivers require a closed command, identity entry and stable direct calls", () => {
  const program = `class Audit:
    def __enter__(self):
        return self
    def __exit__(self, *_): pass
    def run(self): return self.rows()
    def rows(self): return 1
def inspect(audit): return audit.run()
` + command("with Audit() as local:\n        print(inspect(local))");
  const direct = program.replace("def inspect(audit): return audit.run()\n", "").replace("print(inspect(local))", "print(local.run())");
  assert.deepEqual(pythonTool(program), []);
  assert.deepEqual(pythonTool(direct), []);
  const blocked = source => pythonTool(source).includes("CONTRACT-002");
  for (const invalid of [
    direct.replace("return self\n", "return other\n"),
    direct.replace("return self\n", "if flag: return other\n        return self\n"),
    direct.replace("return self\n", "self = other\n        return self\n"),
    direct.replace("return self\n", "self.__class__ = Other\n        return self\n"),
    direct.replace("return self\n", "setattr(self, 'run', other)\n        return self\n"),
    direct.replace("def __enter__", "@wrapper\n    def __enter__"),
    direct.replace("print(local.run())", "local = other; print(local.run())"),
    direct.replace("print(local.run())", "register(local); print(local.run())"),
    direct.replace("print(local.run())", "register(local.run); print(local.run())"),
    direct.replace("with Audit()", "Audit = other\n    with Audit()"),
    direct.replace("print(local.run())", "print(other.run())"),
    program.replace("return audit.run()", "audit = other; return audit.run()"),
    program.replace("return audit.run()", "register(audit); return audit.run()"),
    program.replace("print(inspect(local))", "inspect = other; print(inspect(local))"),
    direct.replace("def rows(self)", "def unused(self)"),
    direct.replace("return self.rows()", "self = other; return self.rows()"),
    direct.replace("return self.rows()", "self.rows = other; return self.rows()"),
    direct.replace("def run(self): return self.rows()", "def run(self):\n        def invoke(self): return self.rows()"),
    direct.replace("def __enter__(self):", "def __new__(cls): return other\n    def __enter__(self):"),
    direct.replace("def __enter__(self):", "def __getattribute__(self, key): return other\n    def __enter__(self):"),
    direct.replace("with Audit()", "from other import Audit\n    with Audit()"),
  ]) assert.ok(blocked(invalid), invalid);
  assert.ok(pythonTool(direct, [["api.py", "from check import Audit"]]).includes("CONTRACT-002"));
  assert.ok(pythonTool(direct.replaceAll("Audit", "StorePolicy")).includes("CONTRACT-001"));
  assert.ok(pythonTool(direct.replace("return 1", "return json.dumps(data)")).includes("CONTRACT-003"));
});

test("only a confined file object implements the archive stream reader", () => {
  const body = "import tarfile\n" + command(`class Reader:
        def __init__(self, stream): self.stream = stream
        def read(self, size=-1): return self.stream.read(size)
    with tarfile.open(fileobj=Reader(source), mode="r|") as package:
        print(len(package.getmembers()))`);
  assert.deepEqual(pythonTool(body), []);
  for (const invalid of [
    body.replace("tarfile.open", "other.open"),
    body.replace("fileobj=", "tarinfo="),
    body.replace("class Reader:", "@publish\n    class Reader:"),
    body.replace("with tarfile", "register(Reader)\n    with tarfile"),
    body.replace("with tarfile", "tarfile.open = other\n    with tarfile"),
    body.replace("with tarfile", "setattr(tarfile, 'open', other)\n    with tarfile"),
    body.replace("return self.stream", "register(self); return self.stream"),
    body.replace("return self.stream", "register(self.read); return self.stream"),
    body.replace("return self.stream", "register(__class__); return self.stream"),
    body.replace("size=-1", "size=-1, *, payload=None"),
    body.replace("import tarfile", "import tarfile\nproxy = tarfile\nproxy.open = other"),
    body.replace("def read", "def export(self): pass\n        def read"),
    body.replace("def read", "@publish\n        def read"),
    body.replace("self.stream.read(size)", "payload"),
    body.replace("class Reader:", "global Reader\n    class Reader:"),
  ]) assert.ok(pythonTool(invalid).includes("CONTRACT-002"), invalid);
  assert.ok(pythonTool(body, [["tarfile.py", "pass"]]).includes("CONTRACT-002"));
  assert.ok(pythonTool(body, [["api.py", "from check import main"]]).includes("CONTRACT-002"));
  assert.ok(pythonTool(body.replaceAll("Reader", "StorePolicy")).includes("CONTRACT-001"));
  assert.ok(pythonTool(body.replace("return self.stream", "json.dumps(data); return self.stream")).includes("CONTRACT-003"));
});

test("closed command exception reasons require exclusive use for raising and stderr diagnostics", () => {
  const errors = `from enum import Enum
class Failure(Enum):
    INVALID = "invalid input"
class AuditError(Exception):
    def __init__(self, reason: Failure):
        self.reason = reason
        super().__init__(reason.value)
`;
  const run = "import sys\n" + command(`try:
        raise AuditError(Failure.INVALID)
    except AuditError as error:
        print(error.reason.value, file=sys.stderr)`);
  const local = errors + run;
  assert.deepEqual(pythonTool(local), []);
  const imported = "from support import AuditError, Failure\n" + run;
  assert.deepEqual(pythonFindings(imported, [["support.py", errors]]), []);
  const reported = (source, extra = []) => pythonFindings(source, extra)
    .some(d => ["check.py", "support.py"].includes(d.file) && d.rule === "CONTRACT-002" && d.line === 2);
  for (const invalid of [
    local + "\nexported = Failure.INVALID",
    local.replace("print(error.reason.value, file=sys.stderr)", "return error.reason.value"),
    local.replace("print(error.reason.value, file=sys.stderr)", "register(error)"),
    local.replace("error.reason.value,", "json.dumps(error.reason.value),"),
    local.replace("file=sys.stderr", "file=output"),
    local.replace("except AuditError", "except Exception").replace("print(error.reason.value, file=sys.stderr)", "return error"),
    local.replace("except AuditError", "except (KeyError, BaseException)")
      .replace("print(error.reason.value, file=sys.stderr)", "register(error)"),
    local.replace("except AuditError", "except (KeyError, Exception)")
      .replace("print(error.reason.value, file=sys.stderr)", "register(error)"),
    local.replace("print(error.reason.value, file=sys.stderr)", "register(sys.exception())"),
    local.replace("import sys", "from sys import exception as current")
      .replace("print(error.reason.value, file=sys.stderr)", "register(current())"),
    local.replace("print(error.reason.value, file=sys.stderr)", "register(sys.exc_info()[1])"),
    local.replace("print(error.reason.value, file=sys.stderr)", "register(globals()['Failure'])"),
    local.replace("raise AuditError", "sys.stderr.write = publish; raise AuditError"),
    local.replace("raise AuditError", "return AuditError"),
    local.replace("raise AuditError", "register(Failure); raise AuditError"),
    local.replace("class Failure(Enum)", "class Failure(str, Enum)"),
    local.replace("from enum import Enum", "from other import Enum"),
    local.replace("raise AuditError", "AuditError = other; raise AuditError"),
    local.replace("self.reason = reason", "self.reason = reason; register(reason)"),
    local.replace("raise AuditError", "print = handler; raise AuditError"),
  ]) assert.ok(reported(invalid), invalid);
  assert.ok(reported(local, [["enum.py", "pass"]]));
  assert.ok(reported(local, [["api.py", "from check import Failure"]]));
  assert.ok(reported(local, [["api.py", "import importlib\npublic = importlib.import_module('check').Failure"]]));
  assert.ok(reported(local, [["api.py", "from . import check\npublic = check.Failure"]]));
  assert.ok(reported(imported + "\nregister(Failure.INVALID)", [["support.py", errors]]));
  assert.ok(pythonTool(local.replaceAll("Failure", "StorePolicy")).includes("CONTRACT-001"));
});

test("a local command reading files and reporting errors still loses helper privacy on production import", () => {
  const tool = `import sys
from pathlib import Path
def verify(value):
    return bool(value)
def main() -> int:
    if not verify(Path("Cargo.toml").read_text()):
        print("invalid input", file=sys.stderr)
        return 1
    return 0
if __name__ == "__main__":
    sys.exit(main())
`;
  const scan = (source, extra = []) => pythonTool(source, [[".github/workflows/verify.yml", ""], ...extra]);
  assert.deepEqual(scan(tool), []);
  assert(scan(tool, [["api.py", "from check import verify"]]).includes("CONTRACT-002"));
  assert(scan(tool.replace('Path("Cargo.toml").read_text()', '"text"')).includes("CONTRACT-002"));
});

const descriptorReader = `import json
MAX_DESCRIPTOR_BYTES = 4096
def read_descriptor_set(stream):
    raw = stream.read(MAX_DESCRIPTOR_BYTES + 1)
    if len(raw) > MAX_DESCRIPTOR_BYTES:
        raise ValueError()
    try:
        descriptor = json.loads(raw.decode("utf-8"), object_pairs_hook=unique, parse_constant=reject)
    except json.JSONDecodeError:
        raise ValueError()
    if not isinstance(descriptor, dict) or set(descriptor) != {"file"}:
        raise ValueError()
    files = descriptor["file"]
    if not isinstance(files, list) or not files:
        raise ValueError()
    return descriptor
def unrelated():
    return 0
`;

test("only reproduced, isolated generator inputs can read a bounded descriptor set", () => {
  const helper = descriptorReader;
  const main = `import sys
from reader import read_descriptor_set
def main():
    for item in read_descriptor_set(sys.stdin.buffer)["file"]:
        print(item["name"])
if __name__ == "__main__":
    main()
`;
  function probe(source, verified, extra = []) {
    const files = new Map([["reader.py", source], ["generate.py", main], ...extra]);
    const result = pythonScopes({ trackedFiles: new Set(files.keys()), readText: f => files.get(f) },
      new Set(), new Set(), verified ? new Set(["generate.py", "reader.py"]) : undefined);
    assert.equal(result.failure, undefined);
    return result.scopes.get("reader.py");
  }
  const valid = probe(helper, true);
  assert.deepEqual([...valid.implementation], [3]);
  assert.equal(valid.quotes.size, 2);
  assert.equal(probe(helper, false).quotes.size, 0);
  assert.equal(probe(helper, true, [["api.py", "from reader import read_descriptor_set"]]).quotes.size, 0);
  for (const source of [helper.replace("MAX_DESCRIPTOR_BYTES + 1", ""), helper.replace('{"file"}', '{"payment"}'),
    helper.replace("return 0", "return json.loads(input())"), helper.replace("return descriptor", "return raw")]) {
    assert.equal(probe(source, true).quotes.size, 0);
  }
});

test("a reviewed protobuf plugin can load a fixed sibling and return only proven native metadata", () => {
  const command = `import runpy
import sys
from pathlib import Path
from google.protobuf.compiler import plugin_pb2
native = runpy.run_path(str(Path(__file__).resolve().with_name("native.py")))
def generate(request):
    return {"core.native-api.json": native["build"](request, native["SOURCE"])}
def compile_request(data):
    response = plugin_pb2.CodeGeneratorResponse()
    request = plugin_pb2.CodeGeneratorRequest.FromString(data)
    for name, body in generate(request).items():
        response.file.add(name=name, content=body + "\\n")
    return response.SerializeToString()
if __name__ == "__main__":
    sys.stdout.buffer.write(compile_request(sys.stdin.buffer.read(4097)))
`;
  const helper = `import json
SOURCE = "api.proto"
def handle(item):
    return item.name
def build(request, source):
    items = [handle(x) for x in request.proto_file]
    return json.dumps({"version": 1, "schema": source, "root": "src/lib.rs", "items": items}, indent=2)
def unrelated():
    return json.dumps(payload)
`;
  const inputs = ["scripts/plugin.py", "scripts/native.py"];
  const verified = ["generated/core.native-api.json"];
  function scan({ plugin = command, sibling = helper, approved = inputs, outputs = verified, extra = [] } = {}) {
    const files = new Map([[inputs[0], plugin], [inputs[1], sibling], ...extra]);
    const result = pythonScopes({ trackedFiles: new Set(files.keys()), readText: f => files.get(f) },
      new Set(), new Set(), new Set(approved), new Set(outputs));
    assert.equal(result.failure, undefined);
    return result.scopes.get(inputs[1]);
  }
  const scope = scan();
  assert.deepEqual([...scope.implementation].sort(), [3, 5]);
  assert.deepEqual([...scope.quotes], [helper.indexOf("dumps")]);
  const repeat = command.replace('native["SOURCE"])}',
    'native["SOURCE"]), "second.rs": native["build"](request, "another.proto")}');
  const records = helper.replace('return json.dumps({"version": 1, "schema": source, "root": "src/lib.rs", "items": items}, indent=2)',
    'return source');
  const dual = repeat.replace("core.native-api.json", "first.rs");
  assert.deepEqual([...scan({ plugin: dual, sibling: records }).implementation].sort(), [3, 5]);
  assert.equal(scan({ plugin: dual, sibling: records, approved: inputs.slice(0, 1) }).implementation.size, 0);
  assert.equal(scan({ plugin: repeat }).quotes.size, 0);
  assert.equal(scan({ plugin: repeat.replace('"second.rs"', '"another.native-api.json"'),
    outputs: [...verified, "generated/another.native-api.json"] }).quotes.size, 0);
  assert.equal(scan({ plugin: dual.replace('native["build"](request, "another.proto")', 'native["build"]'),
    sibling: records }).implementation.size, 0);
  const plugin = command.replace('"core.native-api.json": native', '**others(), **native');
  const sibling = helper.replace("return json.dumps", "proof = json.dumps")
    .replace("def unrelated", '    return {**sources(), "core.native-api.json": proof}\ndef unrelated');
  assert.deepEqual([...scan({ plugin, sibling }).quotes], [sibling.indexOf("dumps")]);
  const multiple = plugin.replace("def generate", `second = runpy.run_path(str(Path(__file__).resolve().with_name("second.py")))
def generate`).replace('native["SOURCE"])}', 'native["SOURCE"]), **second["generate_extra"](request)}');
  const second = 'def generate_extra(request):\n    return {"other.rs": request.name}';
  const approved = [...inputs, "scripts/second.py"];
  function combined(source, code = second, options = {}) {
    return [...scan({ plugin: multiple, sibling: source, approved, extra: [[approved[2], code]], ...options }).quotes];
  }
  assert.deepEqual(combined(sibling), [sibling.indexOf("dumps")]);
  assert.deepEqual(combined(sibling, second, { approved: inputs }), []);
  const earlier = multiple.replace('**others()', '**second["generate_extra"](request)')
    .replace(', **second["generate_extra"](request)}', '}');
  assert.deepEqual(combined(sibling, second.replace("other.rs", "core.native-api.json"), { plugin: earlier }), []);
  for (const altered of [
    second.replace("other.rs", "core.native-api.json"),
    second.replace('"other.rs"', "computed"), second.replace("request.name}", "request.name, **more()}"),
    second.replace("return", "if request: return {}\n    return"), second.replace("def", "@wrapper\ndef"),
  ]) assert.deepEqual(combined(sibling, altered), []);
  const consumers = sibling.replace('"items": items', '"items": consumers(request)') + `
def consumers(request):
    source = "src/adapter.rs"
    return [{"source": source, "guard": "", "declaration": f"pub fn {source}", "probe": source + "suffix"}]
`;
  assert.deepEqual(combined(consumers), [consumers.indexOf("dumps")]);
  for (const altered of [
    consumers + "consumers = other\n", consumers.replace("def consumers", "@wrap\ndef consumers"),
    consumers.replace("def consumers(request)", "def consumers(*request)"),
    consumers.replace("return [{", "if request: return []\n    return [{"),
    consumers.replace('"probe":', '"source":'), consumers.replace('"guard":', '"extra": "", "guard":'),
    consumers.replace('source + "suffix"', "serialize(request)"), consumers.replace("return [{", "return [other, {"),
    consumers.replace('"items": consumers(request)', '"items": other.consumers(request)'),
  ]) assert.deepEqual(combined(altered), []);
  for (const change of [
    { outputs: [] }, { approved: inputs.slice(1) }, { plugin: command }, { sibling: helper },
    { plugin: plugin.replace("**others()", '"core.native-api.json": other') },
    { plugin: plugin.replace('native["SOURCE"])}', 'native["SOURCE"]), **others()}') },
    { plugin: plugin.replace("content=body", "content=publish(body)") },
    ...[
      ['"core.native-api.json"', '"payload.json"'], ['"core.native-api.json"', 'path'],
      ["proof}", "proof, **more()}"], ["proof}", "proof, key: other}"],
      ["proof}", "proof, 'other.rs': proof}"], ["proof}", "publish(proof)}"],
      ["proof}", "proof, 'core.native-api.json': other}"],
      ["proof = ", "global proof\n    proof = "], ["proof = ", "send(proof)\n    proof = "],
      ["return {**sources()", "proof = other\n    return {**sources()"],
      ['"version": 1', '"version": 2'], ["items = [", "if error: return {}\n    items = ["],
    ].map(([a, b]) => ({ sibling: sibling.replace(a, b) })),
  ]) assert.equal(scan({ plugin, sibling, ...change }).quotes.size, 0, JSON.stringify(change));
  assert.equal(scan({ plugin: command.replace('native["SOURCE"])}', 'native["SOURCE"]), **more()}') }).quotes.size, 0);
  for (const change of [
    { approved: inputs.slice(1) }, { approved: inputs.slice(0, 1) },
    { extra: [["app.py", "from scripts.native import build"]] },
    { extra: [["runpy.py", ""]] }, { extra: [["pathlib.py", ""]] },
    ...[
      ["native.py", "../native.py"], ["runpy.run_path", "other.run_path"], ["__file__", "other"],
      ["from pathlib", "from tools"], ["import runpy", "import runpy\nrunpy.run_path = other"],
      ["def generate", "publish(native)\ndef generate"], ['native["build"]', "native[key]"],
      ["def generate", 'native["build"] = custom\ndef generate'],
      ["CodeGeneratorRequest.FromString", "other"], ["__main__", "other"],
    ].map(([a, b]) => ({ plugin: command.replace(a, b) })),
  ]) {
    assert.equal(scan(change).implementation.size, 0, JSON.stringify(change));
  }
  for (const change of [
    { outputs: [] }, { outputs: ["elsewhere.native-api.json"] }, { outputs: [...verified, "other/core.native-api.json"] },
    { extra: [["json.py", ""]] }, { plugin: command.replace("core.native-api.json", "other.json") },
    { plugin: command.replace("response.file.add", "unrelated.file.add") },
    { plugin: command.replace("return response.", "return other.") },
    { plugin: command.replace("name=name", "name=other") }, { plugin: command.replace("content=body", "content=send(body)") },
    { plugin: command.replace("response.file.add", "send(body)\n        response.file.add") },
    ...[
      ['"version": 1', '"version": 2'], ['"items": items', '"items": request'],
      ["indent=2", "default=send"], ["import json", "import json\njson.dumps = other"],
      ["return json.dumps", "if other: return payload\n    return json.dumps"],
    ].map(([a, b]) => ({ sibling: helper.replace(a, b) })),
  ]) assert.equal(scan(change).quotes.size, 0, JSON.stringify(change));
});

test("native inventory writes require a reviewed descriptor pipeline and matching regenerated paths", () => {
  const writer = String.raw`import json
import sys
from pathlib import Path
from reader import read_descriptor_set

ROOT = Path(__file__).resolve().parents[0]
def generate(descriptors):
    results = {}
    for item in descriptors["file"]:
        name = item["name"]
        path = Path(f"evidence/{name}.native-api.json")
        require(path not in results)
        results[path] = dict(version=1, schema=name, root="src/lib.rs", items=item["items"])
    require(results)
    return results

if __name__ == "__main__":
    for dest, metadata in generate(read_descriptor_set(sys.stdin.buffer)).items():
        file = ROOT / dest
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(json.dumps(metadata, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
`;
  const generated = ["evidence/library.native-api.json"];
  const reviewed = ["reader.py", "generate.py"];
  function sites({ source = writer, reader = descriptorReader, inputs = reviewed, artifacts = generated, extra = [] } = {}) {
    const files = new Map([["generate.py", source], ["reader.py", reader], ...extra]);
    const result = pythonScopes({ trackedFiles: new Set(files.keys()), readText: f => files.get(f) },
      new Set(), new Set(), new Set(inputs), new Set(artifacts));
    assert.equal(result.failure, undefined);
    return [...result.scopes.get("generate.py").quotes];
  }
  assert.deepEqual(sites(), [writer.indexOf("dumps")]);
  assert.deepEqual(sites({ source: writer + "payload = json.dumps(request)\n" }), [writer.indexOf("dumps")]);
  for (const changed of [
    { inputs: ["generate.py"] }, { inputs: ["reader.py"] }, { artifacts: [] },
    { artifacts: ["other/library.native-api.json"] }, { artifacts: ["evidence/library.json"] },
    { extra: [["json.py", ""]] }, { extra: [["pathlib/__init__.py", ""]] },
    { extra: [["app.py", "from generate import generate"]] },
    { reader: descriptorReader.replace("MAX_DESCRIPTOR_BYTES + 1", "") },
    ...[
      ['version=1', 'version=2'], ['items=item', 'payload=item'], ["results = {}", "results = custom()"],
      ["results[path]", "results[other]"], ["require(results)", "results.update(other)"],
      ['{name}.native-api.json', '{name}.json'], ['ROOT / dest', 'ROOT / "payload.json"'],
      ["dumps(metadata", "dumps(other"], ["read_descriptor_set(sys.stdin.buffer)", "request"],
      ['descriptors["file"]', 'request["file"]'], ["import sys", "import sys\njson.dumps = custom"],
      ["require(results)", "return request"], ["from reader", "from other"],
      ["from pathlib", "from elsewhere"], ["import sys", "import sys\ndict = override"],
    ].map(([a, b]) => ({ source: writer.replace(a, b) })),
  ]) assert.deepEqual(sites(changed), [], JSON.stringify(changed));
});

test("Python static labels cannot authorize calls, dynamic values or shadowed codecs", () => {
  const source = 'BASE = "Clone, Eq"\nJSON = BASE + ", Serialize, Deserialize"\n';
  const data = 'LABELS = {"é": ("Drop, " + JSON, JSON)}\n';
  assert.deepEqual(pythonTool(source + data), []);
  for (const bad of [
    source + data + "wire = JSON.dumps(record)",
    source + data + "JSON = other",
    source + data + "from another import *",
    source + data + "payload = json.loads(raw)",
    source + data + "def encode(JSON): return JSON(record)",
    source.replace('"Clone, Eq"', "dynamic()") + data,
    source.replace('"Clone, Eq"', "'{\"key\":1}'") + data,
    "import json as JSON\n" + source + data,
  ]) assert.ok(pythonTool(bad).includes("CONTRACT-003"), bad);
});
