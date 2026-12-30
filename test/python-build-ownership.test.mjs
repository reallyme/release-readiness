// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { pythonScopes } from "../scripts/protobuf-package-surface.mjs";

const command = "scripts/verify.py";
const readers = "scripts/build_inputs.py";
const exit = 'if __name__ == "__main__": raise SystemExit(main())';
function scopes(source, helpers = []) {
  const files = new Map([[command, source], ...helpers]);
  const result = pythonScopes({ trackedFiles: new Set(files.keys()), readText: path => files.get(path) },
    new Set(), new Set([command]));
  assert.equal(result.failure, undefined);
  return result.scopes;
}

const tools = `import json
import re
import stat
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAX_CONFIGURATION_BYTES = 2048

def _unique_members(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ToolError(ToolReason.CONFIGURATION)
        result[name] = value
    return result

def _open_configuration(path, flags):
    if not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_NONBLOCK"):
        raise ToolError(ToolReason.CONFIGURATION)
    return os.open(path, flags | os.O_NONBLOCK | os.O_NOFOLLOW)

def configuration():
    path = ROOT / ".github/tools.json"
    try:
        with open(path, 'rb', opener=_open_configuration) as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError
            raw = stream.read(MAX_CONFIGURATION_BYTES + 1)
        if len(raw) > MAX_CONFIGURATION_BYTES:
            raise ValueError
        value = json.loads(raw.decode('utf-8'), object_pairs_hook=_unique_members)
    except (OSError, ValueError, RecursionError):
        raise ValueError
    if not isinstance(value, dict) or value.keys() != {"schema", "tool"} or value["schema"] != 1:
        raise ValueError
    for name, project in (("tool", "org/project"),):
        item = value.get(name)
        if not isinstance(item, dict) or item.keys() != {"version", "sha256", "url"}:
            raise ValueError
        version, digest, url = (item.get(key) for key in ("version", "sha256", "url"))
        if not isinstance(version, str) or not re.fullmatch(r"[0-9]+\\.[0-9]+\\.[0-9]+", version):
            raise ValueError
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ValueError
        asset = f"{name}.zip"
        tag = version
        if url != f"https://github.com/{project}/releases/download/{tag}/{asset}":
            raise ValueError
    return value

def main() -> int:
    validate(configuration())
    return 0

${exit}
`;

test("only bounded build pins from an opened checkout file support a local input proof", () => {
  const line = tools.split("\n").findIndex(text => text.startsWith("def configuration")) + 1;
  const proof = scopes(tools).get(command);
  assert.ok(proof.quotes.has(tools.indexOf("loads")));
  assert.ok(proof.localInputs.get(line)?.has("sha256"));
  for (const edit of [
    tools.replace("parents[1]", "parents[2]"),
    tools.replace(".github/tools.json", "../untrusted.json"),
    tools.replace("def configuration()", "def configuration(request)"),
    tools.replace(" | os.O_NOFOLLOW", ""),
    tools.replace("os.fstat(stream.fileno())", "path.stat()"),
    tools.replace("2048", "99999999"),
    tools.replace("read(MAX_CONFIGURATION_BYTES + 1)", "read()"),
    tools.replace("if name in result", "if False"),
    tools.replace("raw.decode('utf-8')", "raw.decode('utf-8', 'ignore')"),
    tools.replace("object_pairs_hook=_unique_members", "object_hook=consume"),
    tools.replace("url !=", "url =="),
    tools.replace("sha256", "signature"),
    tools.replace("{64}", "{3}"),
    tools.replace('(("tool", "org/project"),)', '()'),
    tools + "open = mock\n",
  ]) assert.ok(!scopes(edit).get(command).quotes.has(edit.indexOf("loads")), edit);
  assert.ok(!scopes(tools, [["api.py", "from scripts.verify import configuration"]]).get(command).quotes.has(tools.indexOf("loads")));
});

const inputs = `import json, math
MAX_METADATA_BYTES = 32 * 1024 * 1024
MAX_PROVENANCE_BYTES = 16 * 1024

class CargoInputError(ValueError): pass

def bounded_bytes(source, limit):
    raw = source.read(limit + 1)
    if len(raw) > limit:
        raise CargoInputError
    return raw

def _members(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise CargoInputError
        result[name] = value
    return result

def _finite(token):
    value = float(token)
    if not math.isfinite(value):
        raise CargoInputError
    return value

def _record(source, limit):
    try:
        text = bounded_bytes(source, limit).decode("utf-8")
        record = json.loads(text, object_pairs_hook=_members, parse_constant=_finite, parse_float=_finite)
    except ValueError:
        raise CargoInputError
    if not isinstance(record, dict):
        raise CargoInputError
    return record

def cargo_metadata(source):
    record = _record(source, MAX_METADATA_BYTES)
    return record

def published_revision(source):
    git = _record(source, MAX_PROVENANCE_BYTES).get("git")
    return git["sha1"]
`;

const cargo = `import subprocess, tempfile
from pathlib import Path
from build_inputs import cargo_metadata, published_revision

def main() -> int:
    with tempfile.TemporaryFile() as output:
        subprocess.run(["cargo", "metadata", "--format-version", "1", "--locked"], stdout=output, check=True)
        output.seek(0)
        record = cargo_metadata(output)
    for package in record['packages']:
        provenance = Path(package["manifest_path"]).parent / ".cargo_vcs_info.json"
        with provenance.open("rb") as source:
            revision = published_revision(source)
        compare(revision)
    return 0

${exit}
`;

test("Cargo metadata spools and provenance inputs are proven together across imports", () => {
  function proven(caller, module) {
    return scopes(caller, [[readers, module]]).get(readers).quotes.has(module.indexOf("loads"));
  }
  assert.ok(proven(cargo, inputs));
  for (const source of [
    cargo.replace("metadata\",", "fetch\","),
    cargo.replace("--locked", "--fetch"),
    cargo.replace("check=True", "shell=True, check=True"),
    cargo.replace("output.seek(0)", 'output.write(data)\n        output.seek(0)'),
    cargo.replace("TemporaryFile()", "NamedTemporaryFile()"),
    cargo.replace("cargo_metadata(output)", "cargo_metadata(stdin)"),
    cargo.replace("published_revision(source)", "published_revision(other)"),
    cargo.replace(".cargo_vcs_info.json", "request.json"),
    cargo + "send(published_revision)\n",
    cargo + "alias = cargo_metadata\n",
  ]) assert.ok(!proven(source, inputs), source);
  for (const source of [
    inputs.replace("source.read(limit + 1)", "source.read()"),
    inputs.replace("if name in result", "if False"),
    inputs.replace("not math.isfinite(value)", "False"),
    inputs.replace("MAX_METADATA_BYTES = 32", "MAX_METADATA_BYTES = 512"),
    inputs.replace("object_pairs_hook=_members", "object_hook=parse"),
    inputs + "save = _record\n",
    inputs + "raw = cargo_metadata(stream)\n",
    inputs + "MAX_PROVENANCE_BYTES = 100000000\n",
  ]) assert.ok(!proven(cargo, source), source);
});

const manifest = `import json
import hashlib
import tempfile
from pathlib import Path

PROFILE = {"debug": False, "opt-level": 3}

def dependencies(selected, hpke):
    aliases = dict(ALIASES)
    result = []
    for alias, name in aliases.items():
        package, features = selected[name]
        result.append(f'{alias}={{package={json.dumps(name)},version="={package["version"]}",default-features=false,features={json.dumps(features)}}}')
    return "\\n".join(result) + "\\n"

def probe_manifest(deps):
    profile = "\\n".join(f"{key}={json.dumps(value)}" for key, value in PROFILE.items())
    return ('[package]\\nname="probe"\\npublish=false\\n[workspace]\\n[dependencies]\\n'
            + deps + '[profile.release]\\n' + profile + "\\n")

def main() -> int:
    with tempfile.TemporaryDirectory() as temporary:
        directory = Path(temporary)
        deps = dependencies(selected, hpke)
        (directory / "Cargo.toml").write_text(probe_manifest(deps))
    return 0

${exit}
`;

test("Cargo manifest quoting is confined to a private unpublished probe directory", () => {
  function approved(text) {
    return scopes(text).get(command).quotes;
  }
  const offsets = [...manifest.matchAll(/dumps/gu)].map(match => match.index);
  assert.deepEqual([...approved(manifest)].sort((a, b) => a - b), offsets);
  for (const changed of [
    manifest.replace("publish=false", "publish=true"),
    manifest.replace('Path(temporary)', 'Path(remote)'),
    manifest.replace("Cargo.toml", "record.json"),
    manifest.replace("probe_manifest(deps))", "expose(probe_manifest(deps)))"),
    manifest.replace("    return 0", "    send(deps)\n    return 0"),
    manifest.replace("    return 0", "        send(deps.encode())\n    return 0"),
    manifest + "registered = dependencies\n",
    manifest + "publish(probe_manifest(other))\n",
  ]) assert.equal(approved(changed).size, 0, changed);
  const leak = manifest.replace("    return \"\\n\"", "    publish(result)\n    return \"\\n\"");
  assert.ok(!approved(leak).has(leak.indexOf("dumps")));
});

test("installed wheel roles require the reviewed setup commands and an observed test binding", () => {
  const script = String.raw`
import ast
from pathlib import PurePosixPath
import runpy

worker = runpy.run_path("scripts/protobuf-python.py")
from protobuf_python_qualification import exercise_helpers, wheel_hooks, qualify_programs

setup = PurePosixPath("packages/python/setup.py")
tag = setup.parent / "tests/test_wheel_tag.py"
build = """
from setuptools import setup
from setuptools.command.bdist_wheel import bdist_wheel
from setuptools.command.build_py import build_py
def native_path(base): return native_filename()
def native_filename(): return "native"
def macos_platform_tag(arch, commands): return "platform"
class BuildPythonWithNativeEngine(build_py):
    def run(self): native_path(self.base); native_filename()
class PlatformWheel(bdist_wheel):
    def finalize_options(self): pass
    def get_tag(self): native_path(self.base); macos_platform_tag(arch, commands)
setup(cmdclass={"build_py": BuildPythonWithNativeEngine, "bdist_wheel": PlatformWheel})
"""
suite = """
import pathlib, pytest, runpy
from unittest.mock import patch
@pytest.fixture(scope="module")
def wheel_tag() -> WheelTag:
    with patch("setuptools.setup"):
        module = runpy.run_path(str(pathlib.Path(__file__).parents[1] / "setup.py"))
        tag: WheelTag = module["macos_platform_tag"]
        assert callable(tag)
        return tag

def test_tag(wheel_tag: WheelTag): wheel_tag("arm64", commands)
"""
def roles(command=build, test=suite, extra="", collected=True):
    modules = {setup: ast.parse(command), tag: ast.parse(test), PurePosixPath("app.py"): ast.parse(extra)}
    users = worker["dependents"](modules)
    cases = {tag: {12} if collected else set()}
    proof = wheel_hooks(modules, users, cases)
    qualify_programs(modules, users, cases, worker["references"], worker["reachable"])
    # A structural proof without the installed wheel's trace cannot grant evidence.
    assert setup not in cases and 5 not in cases[tag]
    return proof

assert roles() == {setup: set(range(5, 13)), tag: {5}}
assert not roles(collected=False)
for extra in ("import setup", "from test_wheel_tag import wheel_tag", "__import__(source)"):
    assert not roles(extra=extra)
for old, new in [
    ("from setuptools import", "from plugin import"),
    ("native_path(self.base); native_filename()", "native_path(); native_filename()"),
    ("def finalize_options(self): pass", "async def extra(self): pass;"),
    ("native_path(self.base); native_filename()", "native_path(self.base); capture(native_filename)"),
    ("setup(cmdclass", "send(PlatformWheel); setup(cmdclass"),
    ("BuildPythonWithNativeEngine(build_py)", "BuildPythonWithNativeEngine(plugin)"),
    ("get_tag(self)", "get_tag(self, data)"),
    ("class PlatformWheel", "native_path = alias;\nclass PlatformWheel"),
    ("native_path(self.base); macos_platform_tag(arch, commands)", "pass"),
    ('"bdist_wheel": PlatformWheel', '"bdist_wheel": Custom'),
]:
    assert not roles(command=build.replace(old, new))
swapped = build.replace("run(self)", "temporary(self)").replace("get_tag(self)", "run(self)")
assert not roles(command=swapped.replace("temporary(self)", "get_tag(self)"))
for old, new in [
    ("unittest.mock", "local"),
    ("import pathlib, pytest, runpy", "import pathlib, pytest, alternate as runpy"),
    ("def wheel_tag()", "def wheel_tag(runpy)"),
    ("test_tag(wheel_tag: WheelTag)", "test_tag(wheel_tag: WheelTag = alternate)"),
    ("module", "function"), ("setup.py", "helper.py"), ("return tag", "return module"),
    ('module["macos_platform_tag"]', 'module["new_tag"]'),
    ('wheel_tag("arm64", commands)', 'send(wheel_tag)'),
]:
    assert not roles(test=suite.replace(old, new))

path = tag.with_name("test_dids_create.py")
provider = """
class CreateOperations(Operations):
    def execute(self): pass
    def never_called(self): pass
def test_native_profile_and_request_defaults():
    CreateOperations().execute()
    assert getattr(dids, record.__name__) is record
"""
def exercises(source):
    modules = {path: ast.parse(source)}
    return exercise_helpers(modules, worker["dependents"](modules), {path: {5}},
                            worker["references"], worker["reachable"])
assert exercises(provider) == {path: {2, 3}}
for other in ["globals()", "getattr(dids, fn)", "getattr = other", "publish(CreateOperations)"]:
    assert not exercises(provider + other)
assert not exercises(provider.replace("getattr(dids,", "getattr(foreign,"))
assert not exercises(provider.replace("CreateOperations().execute()", "pass"))

# The installed trace only exercised execute. The other method and all
# names visible through other modules must remain under review.
path = path.with_name("test_did_key_inputs.py")
probe = """
class _DispatchProbe:
    def execute(self, request_bytes): pass
    def serialize(self): pass
def test_dispatch_only_uses_the_validated_snapshot():
    provider = _DispatchProbe()
    provider.execute(b"request")
"""
assert exercises(probe) == {path: {2, 3}}
for changed in [
    probe.replace("test_dispatch", "unused_dispatch"),
    probe.replace("provider = _DispatchProbe()", "provider = object()"),
    probe + "registered = _DispatchProbe",
    probe + "__all__ = ['_DispatchProbe']",
    probe + "getattr(provider, method)",
]:
    assert not exercises(changed)
assert exercises(probe.replace("def execute(", "def encode(")) == {path: {2}}
path = path.with_name("test_elsewhere.py")
assert exercises(probe) == {path: {2}}
path = PurePosixPath("packages/python/src/test_did_key_inputs.py")
assert not exercises(probe)
`;
  execFileSync("python3", ["-I", "-S", "-B", "-c", script], {
    cwd: new URL("../", import.meta.url), timeout: 10_000,
  });
});

test("signed Wallet child commands need the reviewed run and every private dispatch edge", () => {
  const script = String.raw`
import ast
import runpy
from pathlib import PurePosixPath
worker = runpy.run_path("scripts/protobuf-python.py")
from protobuf_python_qualification import ROOT, signed_wallet_commands, qualify_programs, exercise_helpers, helper_inventory

# A constructor may be reachable only beyond a fixture-dependent skip.
case = PurePosixPath("packages/python/tests/test_wallet_credential_request.py")
suite = {case: ast.parse("""class WalletSubmissionPipe:
    def record_credential_request(self): pass
    def submit_credential_request(self): pass
    def poll_credential_request(self): pass
    def close(self): pass
    def unobserved(self): pass
def test_deferred():
    if not binary: pytest.skip()
    provider = WalletSubmissionPipe()
    provider.close()
""")}
args = suite, worker["dependents"](suite), {case: {7}}, worker["references"], worker["reachable"]
assert not exercise_helpers(*args)
assert exercise_helpers(*args, signed=True) == {case: {1, 2, 3, 4, 5}}
observed = exercise_helpers(*args, signed=True)
receipt = helper_inventory(suite, observed)
assert receipt and receipt != helper_inventory(suite, {case: {1, 2, 3, 4}})
assert helper_inventory(suite, {case: {1, 2, 3, 4, 5, 99}}) is None
assert receipt != helper_inventory({case.with_name("other.py"): suite[case]},
                                   {case.with_name("other.py"): observed[case]})
# Even if the callback keeps its name and line, changing its owner is a different observation.
callback = {case: {5}}
other = {case: ast.parse("class Other:\n\n\n\n    def close(self): pass")}
assert helper_inventory(suite, callback) != helper_inventory(other, callback)
assert helper_inventory({case: ast.parse("class Same: pass")}, {case: {1}}) != helper_inventory(
    {case: ast.parse("def Same(): pass")}, {case: {1}})
qualify_programs(*args, signed=True)
assert args[2] == {case: {7}}

wrapper = ROOT / "with_sdk_wallet_fixtures.py"
submission = ROOT / "export_wallet_submission_fixtures.py"
records = ROOT / "export_wallet_presentation_records.py"
sources = {
    wrapper: """
import sys, tempfile, subprocess
from pathlib import Path
def build_providers(): pass
def run_tests(work, command):
    providers = build_providers()
    for script, package, directory in (
        ("export_wallet_submission_fixtures.py", SUBMISSION, submission),
        ("export_wallet_presentation_records.py", PRESENTATION, presentation),
    ):
        subprocess.run([sys.executable, Path(__file__).with_name(script), providers[package], directory], check=True)
    subprocess.run(command, env=env, check=True)
if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("Supply an SDK test command")
    with tempfile.TemporaryDirectory() as temporary:
        run_tests(Path(temporary), sys.argv[1:])
""",
    submission: """
import asyncio
async def turn(): pass
def decode(): pass
async def fixture():
    await turn()
    await turn()
    await turn()
    await turn()
    decode()
    decode()
async def export(): await fixture()
def main(): asyncio.run(export())
if __name__ == "__main__": main()
""",
    records: """
def approved_record(): pass
def main(): approved_record()
if __name__ == "__main__": main()
""",
}
def analyze(texts):
    modules = {path: ast.parse(source) for path, source in texts.items()}
    users = worker["dependents"](modules)
    # The structural check is necessary but cannot grant roles on its own.
    collected = {}
    qualify_programs(modules, users, collected, {}, set(), signed=True)
    assert not collected
    return signed_wallet_commands(modules, users)
assert analyze(sources) == {wrapper: {4, 5}, submission: {3, 4, 5, 12, 13}, records: {2, 3}}
for path, old, new in [
    (wrapper, "sys.argv[1:]", "sys.argv[2:]"),
    (wrapper, "def run_tests", "async def run_tests"),
    (wrapper, "providers = build_providers()", "providers = other(build_providers())"),
    (wrapper, "providers[package]", "providers[SUBMISSION]"),
    (wrapper, "with_name(script)", "with_name(replaced)"),
    (wrapper, "check=True", "check=False"),
    (wrapper, "env=env", "env=override"),
    (wrapper, "sys.executable", "interpreter"),
    (submission, "asyncio.run", "other.run"),
    (submission, "await turn()", "turn()"),
    (submission, "await fixture()", "fixture()"),
    (submission, "await fixture()", "await fixture(); await fixture()"),
    (submission, "def main()", "callback = decode\ndef main()"),
    (submission, "def decode()", "@decorate\ndef decode()"),
    (records, "def main()", "def main(): pass\ndef main()"),
    (records, "def main()", "def unused(): pass\ndef main()"),
    (records, "def main()", "__all__ = ['main']\ndef main()"),
    (records, 'if __name__', 'if __name__ == "__main__": main()\nif __name__'),
]:
    assert old in sources[path]
    assert not analyze({**sources, path: sources[path].replace(old, new, 1)}), old
for path in sources:
    assert not analyze({p: s for p, s in sources.items() if p != path})
    assert not analyze({**sources, PurePosixPath("app.py"): "import " + path.stem})
assert not analyze({**sources, ROOT / "__init__.py": ""})
`;
  execFileSync("python3", ["-I", "-S", "-B", "-c", script], { cwd: new URL("../", import.meta.url), timeout: 10_000 });
});
