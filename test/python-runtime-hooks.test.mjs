// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";

const command = "scripts/inspect.py";
const entry = 'if __name__ == "__main__": raise SystemExit(main())';

function scan(program, other = [], path = command) {
  const files = new Map([[command, program], ["model.proto", "message Document {}"], ...other]);
  const collector = createDiagnosticCollector();
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: name => files.get(name), collector, fail: () => {},
  });
  return collector.all().filter(finding => finding.file === path);
}

function requireApi(source, declaration, extra) {
  const line = source.split("\n").findIndex(text => text.includes(declaration)) + 1;
  assert.ok(line > 0);
  assert.ok(scan(source, extra).some(d => d.rule === "CONTRACT-002" && d.line === line), source);
}

const http = `import argparse
import urllib.request
import urllib.error
from typing import Any

class Refuse(urllib.request.HTTPRedirectHandler):
    """Reject changes of origin."""
    def redirect_request(self, req: urllib.request.Request, fp: Any, code: int,
                         msg: str, headers: Any, newurl: str) -> None:
        return None

def fetch(request):
    opener = urllib.request.build_opener(Refuse(), urllib.request.HTTPSHandler())
    with opener.open(request, timeout=4) as response:
        return response.read()

def main() -> int:
    parser = argparse.ArgumentParser()
    args = parser.parse_args()
    fetch(args.url)
    return 0

${entry}
`;

test("a process-local redirect refusal can register either an instance or the handler class", () => {
  assert.deepEqual(scan(http), []);
  assert.deepEqual(scan(http.replace("Refuse()", "Refuse").replaceAll(": Any", ": object")), []);
  const codec = http.replace("return response.read()", "return json.loads(response.read())");
  assert.ok(scan(codec).some(d => d.rule === "CONTRACT-003"));
});

test("unverified callbacks, openers, caller graphs and framework bindings remain subject to API checks", () => {
  for (const changed of [
    http.replace("return None", "return req"),
    http.replace("return None", "audit(req)\n        return None"),
    http.replace("return None", "return None\n    def public(self): pass"),
    http.replace("def redirect_request", "@service\n    def redirect_request"),
    http.replace("newurl: str", "newurl: str = ''"),
    http.replace("class Refuse", "@export\nclass Refuse"),
    http.replace("HTTPRedirectHandler", "BaseHandler"),
    http.replace("Refuse()", "Refuse(key)"),
    http.replace("Refuse()", "decorate(Refuse())"),
    http.replace("urllib.request.HTTPSHandler()", "ExportHandlers()"),
    http.replace("urllib.request.HTTPSHandler()", "*extensions"),
    http + "import urllib.request as mutable\nmutable.build_opener = fake",
    http.replace("fetch(args.url)", "pass"),
    http.replace("build_opener", "other"),
    http.replace("def fetch(request)", "def fetch(request, urllib)"),
    http.replace("def fetch(request)", "def fetch(request, Refuse)"),
    http.replace("return response.read()", "return opener"),
    http.replace("with opener.open", "publish(opener)\n    with opener.open"),
    http.replace("with opener.open", "opener = other\n    with opener.open"),
    http.replace("opener.open", "opener.send"),
    http.replace("    opener =", "    global opener\n    opener ="),
    http.replace(entry, ""),
    http + "urllib.request.build_opener = fake",
    http + "setattr(urllib.request, 'build_opener', fake)",
    http + "export = Refuse",
    http + "__all__ = ['Refuse']",
  ]) requireApi(changed, "class Refuse");
  for (const peer of [
    ["scripts/urllib.py", ""], ["urllib/request.py", ""], ["pyproject.toml", ""],
    ["client.py", "from scripts.inspect import Refuse"], ["client.py", "import scripts.inspect"],
    ["client.py", "importlib.import_module(name)"],
  ]) requireApi(http, "def redirect_request", [peer]);
});

const signals = `import signal

def main() -> int:
    state = State()
    def cancel(signum: int, frame: object) -> None:
        state.stop = True
    signal.signal(signal.SIGINT, cancel)
    signal.signal(signal.SIGTERM, cancel)
    while not state.stop and ready():
        handle()
    return 0

${entry}
`;

test("cancellation handlers belong only to a guarded entry with two exclusive signal registrations", () => {
  assert.deepEqual(scan(signals), []);
  for (const changed of [
    signals.replace("state.stop = True", "state.stop = frame"),
    signals.replace("not state.stop", "not other.stop"),
    signals.replace("SIGTERM", "SIGINT"),
    signals.replace("SIGTERM, cancel", "SIGTERM, another"),
    signals.replace("frame: object", "frame: Request"),
    signals.replace("-> None", "-> Response"),
    signals.replace("    while", "    promote(cancel)\n    while"),
    signals.replace("    while", "    promote(locals())\n    while"),
    signals.replace("    def cancel", "    global cancel\n    def cancel"),
    signals.replace("    def cancel", "    @publish\n    def cancel"),
  ]) requireApi(changed, "def cancel");
  requireApi(signals, "def cancel", [["client.py", "from scripts.inspect import main"]]);
  requireApi(signals, "def cancel", [["signal.py", ""]]);
});

const reasons = `import sys
import os
from enum import Enum
sys.dont_write_bytecode = True

class Failure(Enum):
    """Command-local failures."""
    INVALID = "invalid"

class InputError(Exception):
    def __init__(self, reason: Failure):
        self.reason = reason
        super().__init__(reason.value)

def main():
    if not os.environ.get("INPUT"):
        raise InputError(Failure.INVALID)

if __name__ == "__main__":
    sys.dont_write_bytecode = True
    try:
        main()
    except InputError as error:
        sys.stderr.write("failed " + error.reason.value)
`;

test("documented command reasons remain confined to verified diagnostic sinks", () => {
  assert.deepEqual(scan(reasons), []);
  for (const changed of [
    reasons.replace('    INVALID = "invalid"', ""),
    reasons.replace('    INVALID =', '    "extra"\n    INVALID ='),
    reasons.replace('    INVALID =', '    INVALID = "first"\n    INVALID ='),
    reasons.replace('"invalid"', 'get_reason()'),
    reasons.replace("sys.dont_write_bytecode = True", "sys.stderr = output"),
    reasons.replace("sys.dont_write_bytecode = True", "sys.dont_write_bytecode = flag"),
    reasons.replace("sys.stderr.write", "sys.stdout.write"),
    reasons.replace("sys.stderr.write", "emit"),
    reasons.replace("error.reason.value", "format(error.reason.value)"),
    reasons + "publish(Failure.INVALID)\n",
    reasons + "sys.stderr.write = send\n",
  ]) requireApi(changed, "class Failure");
});

test("only direct interpreter termination from the verified handler may consume a reason", () => {
  const exit = reasons.replace('sys.stderr.write("failed " + error.reason.value)',
    "raise SystemExit(error.reason.value) from None").replaceAll(/ *sys\.dont_write_bytecode = True\n/g, "");
  assert.deepEqual(scan(exit), []);
  for (const changed of [
    exit.replace("SystemExit(", "Report("),
    exit.replace(" from None", " from error"),
    exit.replace(" from None", ""),
    exit.replace("error.reason.value", "wrap(error.reason.value)"),
    exit.replace("error.reason.value", "error.reason"),
    exit.replace("error.reason.value", "error.reason.value, other"),
    exit.replace("    try:", "    SystemExit = send\n    try:"),
    exit.replace("raise SystemExit", "capture(error)\n        raise SystemExit"),
  ]) requireApi(changed, "class Failure");
});

const modulePath = "scripts/screens.py";
const sibling = `def capture():
    return read_file()

def read_file():
    return contents()

def independent():
    pass
`;
const driver = `import screens
import os

def main() -> int:
    if os.environ.get("READY"):
        screens.capture()
    return 0

${entry}
`;

test("qualified calls reach the specific command helper and its implementation only", () => {
  function findings(source, code = sibling, extra = []) {
    return scan(source, [[modulePath, code], ...extra], modulePath);
  }
  const api = result => result.filter(d => d.rule === "CONTRACT-002").map(d => d.line);
  assert.deepEqual(api(findings(driver)), [7]);
  const codec = sibling.replace("return contents()", "return json.loads(data)");
  assert.ok(findings(driver, "import json\n" + codec).some(d => d.rule === "CONTRACT-003"));
  for (const altered of [
    driver + "selected = screens.capture\n",
    driver + "import screens as published\n",
    driver + "from screens import capture as alias\n",
    driver + "sys.path.insert(0, directory)\n",
    driver + "importlib.import_module('screens')\n",
    driver + "screens.capture = supplied\n",
    driver + "publish(screens)\n",
    driver + "def indirect(): return screens.capture()\n",
    driver.replace("screens.capture()", "run(screens.capture)"),
    driver.replace("screens.capture()", "screens = supplied\n        screens.capture()"),
    driver.replace(entry, ""),
  ]) assert.ok(api(findings(altered)).includes(1), altered);
  for (const extra of [
    ["client.py", "import screens"], ["client.py", "from scripts.inspect import main"],
    ["scripts/screens/__init__.py", ""], ["other/screens.py", ""], ["pyproject.toml", ""],
  ]) assert.ok(api(findings(driver, sibling, [extra])).includes(1), extra[0]);
  assert.ok(api(findings(driver, sibling + "capture = other\n")).includes(1));
});

const checked = `from enum import Enum
import os

class Problem(Enum):
    MISSING = "missing"
    REJECTED = "rejected"

class CheckError(Exception):
    def __init__(self, reason: Problem):
        self.reason = reason
        super().__init__(reason.value)

def reject(reason: Problem) -> None:
    raise CheckError(reason)

def main() -> int:
    try:
        if not os.environ.get("INPUT"):
            reject(Problem.MISSING)
        reject(Problem.REJECTED)
    except CheckError as error:
        if error.reason is not Problem.MISSING:
            raise
        return 1
    return 0

${entry}
`;

test("a command can raise literal reasons through a closed helper and locally select a recovery path", () => {
  assert.deepEqual(scan(checked), []);
  for (const altered of [
    checked.replace("raise CheckError(reason)", "return CheckError(reason)"),
    checked.replace("raise CheckError(reason)", "announce(reason)\n    raise CheckError(reason)"),
    checked.replace("reject(Problem.REJECTED)", "reject(other)"),
    checked.replace("reject(Problem.REJECTED)", "reject(Problem.UNKNOWN)"),
    checked.replace("reject(Problem.REJECTED)", "reject(Problem.REJECTED, extra)"),
    checked.replace("reject(Problem.REJECTED)", "return reject(Problem.REJECTED)"),
    checked.replace("            raise", "            return error.reason.value"),
    checked.replace("return 1", "return error"),
    checked.replace("is not Problem.MISSING", "is not Problem.UNKNOWN"),
    checked + "public = reject\n",
    checked + "def changes(reject): reject(Problem.MISSING)\n",
  ]) requireApi(altered, "class Problem");
  requireApi(checked, "class Problem", [["other.py", "from scripts.inspect import reject"]]);
});

const progress = `import argparse

class Failure(Exception):
    def __init__(self):
        self.count = 0
        self.first: str | None = None

    def update(self, count: int, first: str | None) -> None:
        if count > self.count:
            self.count = count
        if self.first is None:
            self.first = first

def run():
    try:
        raise Failure()
    except Failure as error:
        error.update(1, None)
        raise

def main() -> int:
    argparse.ArgumentParser().parse_args()
    run()
    return 0

${entry}
`;

test("an exact caught exception may retain local progress before rethrowing", () => {
  assert.deepEqual(scan(progress), []);
  for (const changed of [
    progress.replace("except Failure", "except (Failure, Exception)"),
    progress.replace("error.update", "error = other\n        error.update"),
    progress.replace("error.update", "other.update"),
    progress.replace("error.update(1", "error.update(error"),
    progress.replace("        raise\n", "        return error\n"),
    progress.replace("self.first = first", "self.first = transform(first)"),
    progress.replace("self.count = count", "self.other = count"),
    progress.replace("    run()", "    publish(Failure.update)\n    run()"),
    progress.replace("def run()", "Exception = Other\ndef run()"),
  ]) requireApi(changed, "def update");
  requireApi(progress, "def update", [["sdk.py", "from inspect import Failure\n"]]);
});

const lookup = `import argparse
from dataclasses import dataclass

@dataclass(frozen=True)
class Example:
    expected: int

    def matches(self, value: int) -> bool:
        return value == self.expected

EXAMPLES = {"first": Example(1), "last": Example(2)}

def main() -> int:
    args = argparse.ArgumentParser().parse_args()
    item = EXAMPLES.get(args.key)
    if item is not None and item.matches(args.value):
        return 0
    return 1

${entry}
`;

test("a private frozen receiver requires a single-use homogeneous lookup", () => {
  assert.deepEqual(scan(lookup), []);
  for (const changed of [
    lookup.replace("Example(2)", "Other(2)"),
    lookup.replace("Example(2)", "Example(2), **more"),
    lookup.replace("frozen=True", "frozen=False"),
    lookup.replace(".get(args.key)", ".get(args.key, other)"),
    lookup.replace("    if item", "    item = other\n    if item"),
    lookup.replace("    if item", "    publish(item)\n    if item"),
    lookup.replace("    if item", "    publish(item.matches)\n    if item"),
    lookup.replace("    if item", "    item.matches = replacement\n    if item"),
    lookup.replace("def main", "alias = EXAMPLES\ndef main"),
    lookup.replace("def main", "EXAMPLES['first'] = other\ndef main"),
    lookup.replace("return value == self.expected", "return send(self)"),
  ]) requireApi(changed, "def matches");
  requireApi(lookup, "def matches", [["sdk.py", "import inspect\n"]]);
});

test("only local function values used exclusively by direct lexical invocation are private", () => {
  const script = String.raw`
import ast, sys
sys.path.insert(0, "scripts")
from protobuf_python_receivers import local_declarations
source = """def check(x):
    def allowed(y):
        return y > 0
    return allowed(x)
"""
def proof(text):
    return list(local_declarations(ast.parse(text)))
assert proof(source) == [2]
assert not proof(source.replace("return allowed(x)", "value: allowed(x)"))
assert not proof(source.replace("return allowed(x)", "value: allowed(x) = 1"))
assert proof(source.replace("allowed(x)", "any(allowed(y) for y in x)")) == [2]
for expression in ["allowed", "call(allowed)", "lambda: allowed(x)", "[allowed]", "locals()",
                   "vars()", "getattr(allowed, 'other')", "(allowed(y) for y in x)",
                   "allowed(*x)", "allowed(y=x)", "other.allowed(x)", "'allowed(x)'"]:
    assert not proof(source.replace("allowed(x)", expression))
for line in ["alias = allowed", "return_value = locals()", "return_value = vars()", "eval('allowed')",
             "global allowed", "nonlocal allowed", "del allowed", "allowed = other", "yield allowed(x)",
             "def wrap(): return allowed(x)", "alias = lambda: allowed(x)", "setattr(x, 'saved', allowed)",
             "from module import name as allowed", "for allowed in x: pass"]:
    assert not proof(source.replace("    return allowed", "    " + line + "\n    return allowed")), line
for line in ["    @expose\n    def allowed(y):", "    def allowed(y=x):", "    async def allowed(y):"]:
    assert not proof(source.replace("    def allowed(y):", line))
assert not proof("any = capture\n" + source.replace("allowed(x)", "any(allowed(y) for y in x)"))
`;
  execFileSync("python3", ["-I", "-S", "-B", "-c", script], { cwd: new URL("../", import.meta.url), timeout: 10000 });
});
