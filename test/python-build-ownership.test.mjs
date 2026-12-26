// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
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
