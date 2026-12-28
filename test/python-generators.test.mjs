// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { pythonScopes } from "../scripts/protobuf-package-surface.mjs";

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
  const joined = '", ".join(native[key] for key in ("SOURCE", "OTHER"))';
  function linked(expression, extra = 'OTHER = "second.proto"') {
    const plugin = command.replace("    return {", "    label = " + expression + "\n    return {");
    return scan({ plugin, sibling: helper + extra + "\n" }).quotes.has(helper.indexOf("dumps"));
  }
  assert.ok(linked(joined));
  for (const changed of [
    joined.replace("OTHER", "MISSING"), joined.replace("OTHER", "handle"),
    joined.replace("native[key]", "native[other]"), joined.replace("native[key]", "native[key]()"),
    joined.replace('("SOURCE", "OTHER")', "user_input"), joined.replace('"OTHER"', "key_name"),
    joined.replace("for key", "for other"), joined.replace("))", ") if condition)"),
    joined.replace('", ".join', "forward"),
  ]) assert.equal(linked(changed), false, changed);
  assert.equal(linked(joined, "OTHER = handle"), false);
  assert.equal(linked(joined, 'OTHER = "x"\nOTHER = "y"'), false);
  const expected = `b'{"alg":"HS256","typ":"JWT"}'`;
  const checks = helper.replace("import json", "import json\nfrom google.protobuf import message_factory")
    .replace("def handle(item):", `def require(valid):
    if not valid:
        raise ValueError("invalid option")
def handle(item):
    reader = message_factory.GetMessageClass(item.containing_type)
    options = reader.FromString(item.options.SerializeToString())
    if item.name:
        header = options.Extensions[field]
        require(header == ${expected})`);
  function accepted(source, options) {
    return scan({ sibling: source, ...options }).quotes.has(source.indexOf(expected) + 1);
  }
  assert.ok(accepted(checks));
  assert.ok(!accepted(checks, { outputs: [] }));
  assert.ok(!accepted(checks, { approved: inputs.slice(0, 1) }));
  for (const changed of [
    checks.replace("header == ", ""), checks.replace("header == ", "header + "),
    checks.replace("header == ", "header != "), checks.replace("header == ", "other == "),
    checks.replace("header == ", "header == other == "),
    checks.replace("require(header", "send(header"),
    checks.replace("require(header", "return (header"),
    checks.replace("if not valid:", "if valid:"),
    checks.replace("raise ValueError", "return ValueError"),
    checks.replace("options.Extensions[field]", "supplied_header"),
    checks.replace("reader.FromString", "imitation.FromString"),
    checks.replace("message_factory.GetMessageClass", "local.GetMessageClass"),
    checks.replace("if item.name:", "reader = other\n    if item.name:"),
    checks.replace("require(header", "header = other\n        require(header"),
    checks.replace("def require", "@capture\ndef require"),
    checks + "require = send\n",
  ]) assert.equal(accepted(changed), false);
  const tokenPlugin = command.replace('{"core.native-api.json": native["build"](request, native["SOURCE"])}',
    '{**native["sources"](request, request.proto_file)}');
  const tokenHelper = `from google.protobuf import message_factory
SOURCE = "api.proto"
def require(valid):
    if not valid:
        raise ValueError("invalid option")
def definitions(schema):
    reader = message_factory.GetMessageClass(schema.containing_type)
    metadata = reader.FromString(schema.options.SerializeToString())
    if schema.name:
        protected = metadata.Extensions[header]
        require(protected == ${expected})
    return profiles, budget, seconds, protected
def token_projection(members, header):
    protected = header.decode("ascii")
    return "\\n".join([f'const PROTECTED_HEADER: &[u8] = br#"{protected}"#;'])
def sources(request, files):
    profiles, budget, seconds, protected = definitions(files[SOURCE])
    return {"device_token.rs": token_projection(profiles["TOKEN"], protected)}
`;
  const tokenModule = "contract/src/generated/transport/device_token.rs";
  function headerAccepted(sibling, outputs = [tokenModule], plugin = tokenPlugin) {
    return scan({ plugin, sibling, outputs }).quotes.has(sibling.indexOf(expected) + 1);
  }
  assert.ok(headerAccepted(tokenHelper));
  assert.ok(!headerAccepted(tokenHelper, []));
  assert.ok(!headerAccepted(tokenHelper, ["unrelated/device_token.rs"]));
  assert.ok(!headerAccepted(tokenHelper, [tokenModule], tokenPlugin.replace("request.proto_file)}",
    'request.proto_file), "device_token.rs": "override"}')));
  for (const changed of [
    tokenHelper.replace("require(protected", "export(protected"),
    tokenHelper.replace("protected == ", "protected != "),
    tokenHelper.replace("metadata.Extensions[header]", "other"),
    tokenHelper.replace("header.decode", "substitute.decode"),
    tokenHelper.replace("return profiles, budget, seconds, protected", "return profiles, budget, seconds, other"),
    tokenHelper.replace("{protected}", "{value}"),
    tokenHelper.replace("    return {", "    protected = replacement\n    return {"),
    tokenHelper.replace("    return {", "    send(protected)\n    return {"),
    tokenHelper.replace('profiles["TOKEN"], protected', 'profiles["TOKEN"], other'),
  ]) assert.equal(headerAccepted(changed), false, changed);
  const mixed = checks.replace(`require(header == ${expected})`, `require(header == ${expected}); send(${expected})`);
  assert.ok(accepted(mixed));
  assert.ok(!scan({ sibling: mixed }).quotes.has(mixed.lastIndexOf(expected) + 1));
  const scope = scan();
  assert.deepEqual([...scope.implementation].sort(), [3, 5]);
  assert.deepEqual([...scope.quotes], [helper.indexOf("dumps")]);
  // One analysis can cover multiple entry points with the same local
  // namespace name. A second plugin cannot supply or invalidate the first
  // plugin's evidence unless it actually consumes the same helper.
  const other = command.replace("native.py", "other.py").replace("core.native", "other.native");
  const twoPlugins = {
    approved: [...inputs, "scripts/other.py", "scripts/extra.py"],
    outputs: [...verified, "generated/other.native-api.json"],
    extra: [["scripts/other.py", helper], ["scripts/extra.py", other]],
  };
  const duplicate = command.replace("def generate",
    'again = runpy.run_path(str(Path(__file__).resolve().with_name("native.py")))\ndef generate');
  for (const plugin of [duplicate, command.replace("def generate", "Path = other\ndef generate")]) {
    assert.equal(scan({ ...twoPlugins, plugin }).quotes.size, 0);
  }
  assert.deepEqual(scan({ ...twoPlugins, extra: [
    ["scripts/other.py", helper], ["scripts/extra.py", other.replace("def generate", "Path = other\ndef generate")],
  ] }).quotes, scope.quotes);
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
  const local = sibling.replace("    items =", "    def budget():\n        return 12\n    items =")
    .replace("**sources(),", '"limits.rs": budget(),');
  assert.deepEqual([...scan({ plugin, sibling: local }).quotes], [local.indexOf("dumps")]);
  for (const change of [
    local.replace("    items =", "    if flag: return {}\n    items ="),
    local.replace("budget():", "budget(limit=(yield 1)):"),
    local.replace("    return {", "    yield 1\n    return {"),
  ]) assert.equal(scan({ plugin, sibling: change }).quotes.size, 0);
  const multiple = plugin.replace("def generate", `second = runpy.run_path(str(Path(__file__).resolve().with_name("second.py")))
def generate`).replace('native["SOURCE"])}', 'native["SOURCE"]), **second["generate_extra"](request)}');
  const second = 'def generate_extra(request):\n    return {"other.rs": request.name}';
  const approved = [...inputs, "scripts/second.py"];
  const forward = multiple.replace('generate_extra"](request)', 'generate_extra"](request, native["build"])');
  const consumer = 'def generate_extra(request, emit):\n    return render(request, emit)\n' +
    'def render(request, writer):\n    return {"other.rs": writer(request, "other.proto")}';
  const callback = (source, options = {}) => scan({
    plugin: forward, approved, extra: [[approved[2], source]], ...options,
  });
  assert.deepEqual([...callback(consumer).implementation].sort(), [3, 5]);
  assert.equal(callback(consumer).quotes.size, 0);
  for (const altered of [
    consumer.replace("render(request, emit)", "emit"),
    consumer.replace("render(request, emit)", "unknown(request, emit)"),
    consumer.replace("return render", "register(emit)\n    return render"),
    consumer.replace("return render", "register(locals())\n    return render"),
    consumer.replace("return render", "emit = another\n    return render"),
    consumer.replace("return render", "return generate_extra"),
    consumer.replace("def render", "@wrap\ndef render"),
    consumer.replace("writer(request,", "publish(writer,"),
    consumer.replace("writer(request,", "saved(writer)(request,"),
    consumer + "\nrender = other",
  ]) assert.equal(callback(altered).implementation.size, 0, altered);
  assert.equal(callback(consumer, { approved: inputs }).implementation.size, 0);
  assert.equal(callback(consumer, { extra: [[approved[2], consumer], ["app.py", "import second"]] }).implementation.size, 0);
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

test("each native inventory from one plugin has a distinct verified destination", () => {
  const driver = `import runpy
import sys
from pathlib import Path
from google.protobuf.compiler import plugin_pb2
native = runpy.run_path(str(Path(__file__).resolve().with_name("native.py")))
def generate(request):
    return {**native["sources"](request)}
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
def binding(item):
    return item.name
def sources(request):
    a = [binding(x) for x in request.proto_file]
    first = json.dumps({"version": 1, "schema": "api.proto", "root": "a/lib.rs", "items": a}, indent=2)
    b = [binding(x) for x in request.proto_file]
    second = json.dumps({"version": 1, "schema": "api.proto", "root": "b/lib.rs", "items": b}, indent=2)
    return {"a.native-api.json": first, "b.native-api.json": second}
`;
  const paths = ["gen/a.native-api.json", "gen/b.native-api.json"];
  function recognized(source, outputs = paths) {
    const files = new Map([["scripts/plugin.py", driver], ["scripts/native.py", source]]);
    const result = pythonScopes({ trackedFiles: new Set(files.keys()), readText: f => files.get(f) },
      new Set(), new Set(), new Set(files.keys()), new Set(outputs));
    assert.equal(result.failure, undefined);
    const sites = result.scopes.get("scripts/native.py").quotes;
    return [...source.matchAll(/json\.(dumps)/gu)].map(m => sites.has(m.index + 5));
  }
  assert.deepEqual(recognized(helper), [true, true]);
  const original = '"version": 1, "schema": "api.proto", "root": "a/lib.rs", "items": a';
  const reordered = '"items": a, "root": "a/lib.rs", "version": 1, "schema": "api.proto"';
  assert.deepEqual(recognized(helper.replace(original, reordered)), [true, true]);
  for (const fields of [
    reordered.replace('"version": 1', '"version": 2'),
    reordered.replace('"items": a', '"items": request'),
    reordered.replace('"schema":', 'key:'),
    reordered.replace('"schema":', '"root":'),
    reordered + ', "items": a', reordered + ", **more",
  ]) assert.deepEqual(recognized(helper.replace(original, fields)), [false, true], fields);
  assert.deepEqual(recognized(helper, paths.slice(1)), [false, true]);
  assert.deepEqual(recognized(helper, paths.slice(0, 1)), [true, false]);
  assert.deepEqual(recognized(helper, [...paths, "elsewhere/a.native-api.json"]), [false, true]);
  for (const [from, to] of [
    ["b = [", "send(first)\n    b = ["], ["b = [", "first = other\n    b = ["],
    ["a.native-api.json", "response.json"], ['"items": a', '"items": request'],
    ['"a.native-api.json": first', '"a.native-api.json": wrap(first)'],
    ['"a.native-api.json": first', '"a.native-api.json": first, "copy.rs": first'],
    ["first = ", "global first\n    first = "],
  ]) assert.deepEqual(recognized(helper.replace(from, to)), [false, true], to);
  for (const [from, to] of [
    ["b.native-api.json", "a.native-api.json"], ["second}", "second, **other()}"],
    ["second}", "first}"], ["b = [", "inspect(locals())\n    b = ["],
  ]) assert.deepEqual(recognized(helper.replace(from, to)), [false, false], to);
});

test("reviewed response templates must reach both generated Rust files unchanged", () => {
  const plugin = `import runpy
import sys
from pathlib import Path
from google.protobuf.compiler import plugin_pb2
native = runpy.run_path(str(Path(__file__).resolve().with_name("native.py")))
def generate(request):
    return {**native["emit"](request.proto_file[0])}
def compile_request(data):
    response = plugin_pb2.CodeGeneratorResponse()
    request = plugin_pb2.CodeGeneratorRequest.FromString(data)
    for name, body in generate(request).items():
        response.file.add(name=name, content=body + "\\n")
    return response.SerializeToString()
if __name__ == "__main__":
    sys.stdout.buffer.write(compile_request(sys.stdin.buffer.read(4097)))
`;
  const source = String.raw`def emit(metadata):
    code_key, = failure_keys(metadata, "BindingFailureBody", ("code",))
    challenge_key, message_key = failure_keys(metadata, "ChallengeRejectionBody", ("code", "message"))
    rejection = values.Extensions[extension]
    lines = ["fn binding_failure_body(status: u16) -> &'static [u8] {", "    match status {"]
    for status, name in sorted(codes[1:], key=lambda pair: pair[0] == 500):
        pattern = "_" if status == 500 else str(status)
        code = name.removeprefix("BINDING_FAILURE_").lower()
        lines.append(f'        {pattern} => br#"{{"{code_key}":"{code}"}}"#,')
    require(rejection.code == dict(codes)[400].removeprefix("BINDING_FAILURE_").lower())
    require(rejection.message == "Invalid request")
    payload = f'{{"{challenge_key}":"{rejection.code}","{message_key}":"{rejection.message}"}}'
    return {
        "binding_failure.rs": "\n".join([*lines, "    }", "}"]),
        "challenge_rejection.rs": f'const INVALID_REQUEST_BODY: &[u8] = br#"{payload}"#;',
    }
`;
  const paths = ["scripts/plugin.py", "scripts/native.py"];
  const files = ["binding_failure.rs", "challenge_rejection.rs"].map(name => "contract/src/generated/transport/" + name);
  function sites({ driver = plugin, emitter = source, reviewed = paths, generated = files } = {}) {
    const texts = new Map([[paths[0], driver], [paths[1], emitter]]);
    const result = pythonScopes({ trackedFiles: new Set(paths), readText: key => texts.get(key) },
      new Set(), new Set(), new Set(reviewed), new Set(generated));
    assert.equal(result.failure, undefined);
    return [...result.scopes.get(paths[1]).quotes].sort((a, b) => a - b);
  }
  assert.deepEqual(sites(), [source.indexOf("append(f'") + 8, source.indexOf("payload = f'") + 11]);
  const extended = source.replace("    return {", '    return {"other.rs": render(metadata),');
  assert.deepEqual(sites({ emitter: extended }), sites());
  for (const generated of [files.slice(1), files.slice(0, 1), ["out/binding_failure.rs", "out/challenge_rejection.rs"]]) {
    assert.deepEqual(sites({ generated }), []);
  }
  assert.deepEqual(sites({ reviewed: paths.slice(0, 1) }), []);
  assert.deepEqual(sites({ driver: plugin.replace("[0])}", "[0]), **other()}") }), []);
  assert.deepEqual(sites({ driver: plugin.replace("content=body", "content=modified(body)") }), []);
  for (const emitter of [
    source.replace("    return {", '    return {**more(),'),
    source.replace("    return {", '    return {"binding_failure.rs": "other",'),
    source.replace("    return {", "    send(payload)\n    return {"),
    source.replace("    for status", "    leak(lines)\n    for status"),
    source.replace("lines = [", "lines = alias = ["),
    source.replace("lines = [", "rejection = other\n    lines = ["),
    source.replace("BindingFailureBody", "Other"),
    source.replace("Invalid request", "diagnostic"),
    source.replace("{rejection.code}", "{error}"),
    source.replace("{code_key}", "code"),
    source.replace("{payload}", "{payload!r}"),
    source.replace("binding_failure.rs", "other.rs"),
  ]) assert.deepEqual(sites({ emitter }), []);
});
