# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Trace bounded compiler and build-tool JSON at individual AST sites."""

import ast
import re

from protobuf_python_calls import function_body, module_nodes, rebound
from protobuf_python_commands import clean_module, dotted, statement_is, statements_in
from protobuf_python_generators import descriptor_sites, inventory_items
from protobuf_python_probes import assignment, constant, relative, repository_root
from protobuf_python_cargo import cargo_path, cargo_sources, fingerprint, manifest_quotes
from protobuf_python_tools import expression, only_use, reflective_access, site


def import_name(tree, module, name):
    bindings = [a for stmt in tree.body if isinstance(stmt, ast.ImportFrom) and not stmt.level and stmt.module == module
                for a in stmt.names if a.name == name and not a.asname]
    return len(bindings) == 1 and not rebound(tree, name, original=bindings[0])


def output_path(tree, key):
    if not isinstance(key, ast.Name):
        return None
    writes = [stmt for stmt in tree.body if assignment(stmt) and assignment(stmt).id == key.id]
    if len(writes) != 1 or rebound(tree, key.id, original=assignment(writes[0])):
        return None
    value = writes[0].value
    if (isinstance(value, ast.Call) and dotted(value.func) == "Path" and len(value.args) == 1 and not value.keywords
            and re.fullmatch(r"[a-zA-Z0-9_/-]+\.native-api\.json", constant(value.args[0]))):
        return value.args[0].value


def inventory_dump(fn, body):
    if len(body) < 2:
        return None
    record, output = body[-2:]
    target = assignment(record)
    if not target or not isinstance(record.value, ast.Dict):
        return None
    fields = [(constant(k), v) for k, v in zip(record.value.keys, record.value.values)]
    if not isinstance(inventory_items(fields), ast.Name):
        return None
    # No second use or alternate return may turn the proof into a data export.
    if not expression(output.value, f'(json.dumps({target.id}, indent=2) + "\\n").encode()'):
        return None
    call = output.value.func.value.left
    if not only_use(fn, target.id, target, {call.args[0]}):
        return None
    return call


def inventory_projections(tree, fn, inventories):
    if (not isinstance(fn, ast.FunctionDef) or fn.decorator_list
            or not fn.args.args or getattr(fn, "type_params", ()) or not isinstance(fn.body[-1], ast.Return)
            or any(isinstance(n, (ast.Yield, ast.YieldFrom)) or isinstance(n, ast.Return) and n is not fn.body[-1]
                   for n in ast.walk(fn))):
        return
    if not any(isinstance(n, ast.Subscript) and dotted(n.value) == fn.args.args[0].arg and constant(n.slice) == "file"
               for n in function_body(fn)):
        return
    call = inventory_dump(fn, fn.body)
    if call and not rebound(tree, fn.name, original=fn):
        yield call, None
        return
    if len(fn.body) < 3 or not isinstance(fn.body[-2], ast.For):
        return
    loop = fn.body[-2]
    if not (isinstance(loop.body[-1], ast.Assign) and len(loop.body[-1].targets) == 1 and not loop.orelse
            and isinstance(loop.target, ast.Tuple) and len(loop.target.elts) == 2
            and isinstance(loop.target.elts[1], ast.Tuple) and len(loop.target.elts[1].elts) == 2):
        return
    package, dest = loop.target.elts[1].elts[0], loop.body[-1].targets[0]
    if not (isinstance(package, ast.Name) and isinstance(dest, ast.Subscript) and isinstance(dest.value, ast.Name)
            and expression(dest.slice, f'Path(f"scripts/{{{package.id}}}.native-api.json")')
            and not rebound(fn, package.id, original=package)):
        return
    if not (isinstance(loop.iter, ast.Call) and not loop.iter.args and not loop.iter.keywords
            and isinstance(loop.iter.func, ast.Attribute) and loop.iter.func.attr == "items"):
        return
    tables = [stmt for stmt in tree.body if assignment(stmt) and assignment(stmt).id == dotted(loop.iter.func.value)]
    if len(tables) != 1 or not isinstance(tables[0].value, ast.Dict) or not tables[0].value.keys:
        return
    table = tables[0]
    if rebound(tree, assignment(table).id, original=assignment(table)):
        return
    packages = set()
    for item in table.value.values:
        if not isinstance(item, ast.Tuple) or len(item.elts) != 2:
            return
        name = constant(item.elts[0])
        if not re.fullmatch("[a-z0-9_-]+", name) or f"scripts/{name}.native-api.json" not in inventories or name in packages:
            return
        packages.add(name)
    targets = [assignment(s) for s in fn.body if assignment(s) and statement_is(s, f"{dest.value.id} = {{}}")]
    if (len(targets) != 1 or dotted(fn.body[-1].value) != dest.value.id
            or not only_use(fn, dest.value.id, targets[0], {dest.value, fn.body[-1].value})):
        return
    call = inventory_dump(fn, loop.body)
    if call and not rebound(tree, fn.name, original=fn):
        yield call, packages


def inventory_writer(tree, writer, helpers, reader, inventories):
    if writer.decorator_list or len(writer.body) not in (3, 4) or len(writer.args.args) != 2:
        return
    first, second, *extra, loop = writer.body
    if (not assignment(first) or not assignment(second)
            or not statement_is(first, f"{assignment(first).id} = {reader}({writer.args.args[0].arg})")
            or not isinstance(loop, ast.For) or not isinstance(loop.target, ast.Tuple) or len(loop.target.elts) != 2
            or not all(isinstance(t, ast.Name) for t in loop.target.elts)):
        return
    files, outputs = assignment(first).id, assignment(second).id
    relative, payload = [t.id for t in loop.target.elts]
    if not statement_is(loop, (
        f"for {relative}, {payload} in {outputs}.items():\n"
        f"    if {writer.args.args[1].arg}:\n"
        f"        (ROOT / {relative}).write_bytes({payload})\n"
        f"    else:\n"
        f"        require((ROOT / {relative}).read_bytes() == {payload})"
    )):
        return
    sites, expected, names = set(), {}, set()
    if isinstance(second.value, ast.Dict) and not extra:
        pairs = list(zip(second.value.keys, second.value.values))
    elif (extra and isinstance(second.value, ast.Call) and isinstance(extra[0], ast.Assign) and len(extra[0].targets) == 1
          and isinstance(extra[0].targets[0], ast.Subscript) and dotted(extra[0].targets[0].value) == outputs):
        pairs = [(None, second.value), (extra[0].targets[0].slice, extra[0].value)]
    else:
        return
    for key, value in pairs:
        if not (isinstance(value, ast.Call) and isinstance(value.func, ast.Name)
                and not value.keywords and value.args and dotted(value.args[0]) == files
                and all(isinstance(a, ast.Name) and a.id.isupper() for a in value.args[1:])):
            return
        builder = helpers.get(value.func.id)
        if not builder:
            return
        call, packages, fn = builder
        expected.setdefault(fn, set()).add(value.func)
        if key is None:
            if not packages:
                return
            names.update(f"scripts/{name}.native-api.json" for name in packages)
        else:
            name = output_path(tree, key)
            if packages or name not in inventories or name in names:
                return
            names.add(name)
        sites.add(site(call))
    if all(only_use(tree, fn.name, fn, uses) for fn, uses in expected.items()):
        yield from sites


def generator_sites(path, modules, reviewed, internal, inventories):
    # This generator style is invoked both as a standalone Buf wrapper and
    # from the command checking stale output. Require both authenticated
    # inputs and a closed local caller graph, including the descriptor parser.
    if (str(path) not in reviewed or path not in internal
            or not clean_module(modules[path], "json")):
        return
    tree = modules[path]
    owners = [fn for fn in tree.body if isinstance(fn, ast.FunctionDef) and fn.lineno in internal[path]]
    # The compiler descriptor is an input even for generators that only
    # emit wire views. Prove its caller independently of any inventory writer.
    sites = descriptor_sites(tree, owners)
    if sites and (inventories or any(
            str(caller) in reviewed and any(imported_readers(caller, modules, reviewed, internal, path))
            for caller in internal if caller != path and caller.parent == path.parent)):
        yield from sites
    if not inventories:
        return
    if not import_name(tree, "pathlib", "Path") or "ROOT" not in repository_root(path, tree, modules):
        return
    if not all(clean_module(tree, name) for name in ("tempfile", "subprocess")):
        return
    helpers = {fn.name: (call, packages, fn) for fn in owners
               for call, packages in inventory_projections(tree, fn, inventories)}
    if not helpers:
        return
    for reader in imported_readers(path, modules, reviewed, internal):
        for writer in owners:
            yield from inventory_writer(tree, writer, helpers, reader, inventories)


def imported_readers(path, modules, reviewed, internal, expected=None):
    tree = modules[path]
    for stmt in tree.body:
        if not isinstance(stmt, ast.ImportFrom) or stmt.level or not stmt.module:
            continue
        sibling = path.with_name(stmt.module + ".py")
        if expected is not None and sibling != expected:
            continue
        if str(sibling) not in reviewed or sibling not in internal:
            continue
        peer = modules[sibling]
        readers = [fn for fn in peer.body if isinstance(fn, ast.FunctionDef) and fn.lineno in internal[sibling]]
        if not descriptor_sites(peer, readers):
            continue
        for fn in readers:
            if (not import_name(tree, stmt.module, fn.name) or len(fn.body) != 1
                    or not statement_is(fn.body[0], "with path.open('rb') as stream:\n    return read_descriptor(stream)")):
                continue
            yield fn.name


def private_build_sites(path, modules, internal, reviewed, inventories, inputs):
    tree = modules[path]
    if not clean_module(tree, "json") or any(
            {"pathlib", "json", "hashlib", "subprocess", "tempfile", "os", "stat", "re", "math"}.intersection((*p.parts, p.stem)) for p in modules):
        return
    yield from generator_sites(path, modules, reviewed, internal, inventories)
    yield from cargo_sources(path, modules, internal)
    parents = {child: node for node in module_nodes(tree) for child in ast.iter_child_nodes(node)}
    cargo = clean_module(tree, "subprocess") and not rebound(tree, "str")
    hashing = clean_module(tree, "hashlib")
    manifest = hashing and import_name(tree, "pathlib", "Path") and clean_module(tree, "tempfile")
    for fn in tree.body:
        if not isinstance(fn, ast.FunctionDef) or fn.lineno not in internal[path] or fn.decorator_list:
            continue
        if (path in inputs and (proof := build_parameters(tree, fn))
                and import_name(tree, "pathlib", "Path") and "ROOT" in repository_root(path, tree, modules)):
            location, names = proof
            inputs[path].extend((fn.lineno, name) for name in sorted(names))
            yield location
        for call in function_body(fn):
            if not isinstance(call, ast.Call) or dotted(call.func) != "json.dumps":
                continue
            if (cargo and cargo_path(fn, call) or hashing and fingerprint(tree, fn, call, parents)
                    or manifest and manifest_quotes(tree, fn, call, parents)):
                yield site(call)


def release_tool_checks(checks, keys):
    if (not isinstance(checks.target, ast.Tuple) or [dotted(t) for t in checks.target.elts] != ["name", "project"]
            or not isinstance(checks.iter, ast.Tuple) or not checks.iter.elts or len(checks.body) != 8):
        return False
    projects = set()
    for pair in checks.iter.elts:
        if not isinstance(pair, ast.Tuple) or len(pair.elts) != 2:
            return False
        name, project = map(constant, pair.elts)
        if name not in keys or name in projects or not re.fullmatch(r"[\w.-]+/[\w.-]+", project):
            return False
        projects.add(name)
    item, shape, unpack, version, digest, asset, tag, url = checks.body
    if not (statement_is(item, "item = value.get(name)") and assignment(asset) and assignment(asset).id == "asset"
            and assignment(tag) and assignment(tag).id == "tag" and not any(
                isinstance(n, ast.Call) for stmt in (asset, tag) for n in ast.walk(stmt))
            and statement_is(unpack, "version, digest, url = (item.get(key) for key in ('version','sha256','url'))")):
        return False
    predicates = [
        (shape, "not isinstance(item, dict) or item.keys() != {'version', 'sha256', 'url'}"),
        (version, r"not isinstance(version, str) or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version)"),
        (digest, "not isinstance(digest, str) or not re.fullmatch('[0-9a-f]{64}', digest)"),
        (url, "url != f'https://github.com/{project}/releases/download/{tag}/{asset}'"),
    ]
    return all(isinstance(node, ast.If) and not node.orelse and len(node.body) == 1
               and isinstance(node.body[0], ast.Raise) and expression(node.test, text)
               for node, text in predicates)


def build_parameters(tree, fn):
    # A zero-argument, command-private configuration reader cannot consume
    # an RPC payload. Keep its exact member vocabulary for the independent
    # request-field collision check in the declaration verifier.
    if list(ast.iter_child_nodes(fn.args)) or fn.returns or fn.decorator_list or len(fn.body) != 5:
        return
    callers = [n.func for main in tree.body if isinstance(main, ast.FunctionDef) and main.name == "main"
               for n in function_body(main) if isinstance(n, ast.Call) and dotted(n.func) == fn.name
               and not n.args and not n.keywords]
    if len(callers) != 1 or not only_use(tree, fn.name, fn, set(callers)) or reflective_access(tree):
        return
    path, read, shape, checks, result = fn.body
    if (not assignment(path) or assignment(path).id != "path" or not re.fullmatch(
            r"\.github/[a-z0-9_-]+\.json", relative(path.value, "ROOT") or "")
            or not statement_is(result, "return value")
            or not isinstance(read, ast.Try) or len(read.body) != 3 or read.orelse or read.finalbody
            or not all(len(h.body) == 1 and isinstance(h.body[0], ast.Raise) for h in read.handlers)):
        return
    opening, cap, parse = read.body
    if (not isinstance(opening, ast.With) or len(opening.items) != 1 or len(opening.body) != 2
            or not expression(opening.items[0].context_expr, "open(path, 'rb', opener=_open_configuration)")
            or dotted(opening.items[0].optional_vars) != "stream"
            or not statement_is(opening.body[1], "raw = stream.read(MAX_CONFIGURATION_BYTES + 1)")
            or not statement_is(parse, "value = json.loads(raw.decode('utf-8'), object_pairs_hook=_unique_members)")):
        return
    for check, condition in (
        (opening.body[0], "not stat.S_ISREG(os.fstat(stream.fileno()).st_mode)"),
        (cap, "len(raw) > MAX_CONFIGURATION_BYTES"),
    ):
        if (not isinstance(check, ast.If) or not expression(check.test, condition) or check.orelse
                or len(check.body) != 1 or not isinstance(check.body[0], ast.Raise)):
            return
    # Pinning a tool requires a closed shape, a digest, and a constructed
    # release URL. A permissive object reader cannot qualify by filename.
    if (not isinstance(shape, ast.If) or shape.orelse or len(shape.body) != 1 or not isinstance(shape.body[0], ast.Raise)
            or not isinstance(shape.test, ast.BoolOp) or not isinstance(shape.test.op, ast.Or)
            or not isinstance(checks, ast.For) or checks.orelse):
        return
    members = [n.comparators[0] for n in shape.test.values if isinstance(n, ast.Compare) and len(n.ops) == 1
               and isinstance(n.ops[0], ast.NotEq) and expression(n.left, "value.keys()")
               and isinstance(n.comparators[0], ast.Set)]
    if len(members) != 1 or not all(constant(n) for n in members[0].elts):
        return
    if not release_tool_checks(checks, {constant(item) for item in members[0].elts}):
        return
    if not all(clean_module(tree, m) for m in ("os", "stat", "re")) or any(rebound(tree, n) for n in ("open", "len", "str", "isinstance", "dict")):
        return
    if not any(assignment(n) and assignment(n).id == "MAX_CONFIGURATION_BYTES"
               and isinstance(n.value, ast.Constant) and type(n.value.value) is int and 0 < n.value.value <= 65536
               and not rebound(tree, "MAX_CONFIGURATION_BYTES", original=assignment(n)) for n in tree.body):
        return
    if not any(isinstance(n, ast.FunctionDef) and not rebound(tree, "_open_configuration", original=n)
               and statement_is(n, """
def _open_configuration(path, flags):
    if not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_NONBLOCK"):
        raise ToolError(ToolReason.CONFIGURATION)
    return os.open(path, flags | os.O_NONBLOCK | os.O_NOFOLLOW)""") for n in tree.body):
        return
    unique = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_unique_members"]
    if (len(unique) != 1 or unique[0].decorator_list or rebound(tree, "_unique_members", original=unique[0])
            or not statement_is(unique[0], """
def _unique_members(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ToolError(ToolReason.CONFIGURATION)
        result[name] = value
    return result""")):
        return
    names = {n.id for n in ast.walk(fn) if isinstance(n, ast.Name)}
    names.update(n.value for n in ast.walk(fn) if isinstance(n, ast.Constant)
                 and isinstance(n.value, str) and n.value.isidentifier())
    return site(parse.value), names


def typed_collection(fn, arg, kind):
    # Verify how a descriptor collection is assembled, including every use
    # of its mutable builder before it becomes an immutable tuple.
    if (not isinstance(arg, ast.Call) or dotted(arg.func) != "tuple" or arg.keywords
            or len(arg.args) != 1 or not isinstance(arg.args[0], ast.Name)):
        return False
    builder = arg.args[0].id
    origin = [assignment(s) for s in fn.body if statement_is(s, f"{builder} = []")]
    if len(origin) != 1:
        return False
    for loop in fn.body:
        if not isinstance(loop, ast.For) or loop.orelse or not isinstance(loop.body[-1], ast.Expr):
            continue
        append = loop.body[-1].value
        if (isinstance(append, ast.Call) and dotted(append.func) == f"{builder}.append"
                and len(append.args) == 1 and not append.keywords and isinstance(append.args[0], ast.Call)
                and dotted(append.args[0].func) == kind and origin[0].lineno < loop.lineno
                and only_use(fn, builder, origin[0], {arg.args[0], append.func.value})):
            return True
    return False


def descriptor_indexes(path, modules, reviewed, internal):
    # A generator may keep a frozen index of parsed enum and message
    # definitions. This is a compiler data structure, not an emitted model.
    # Check the sole constructor and its sources in the authenticated graph.
    tree = modules[path]
    if str(path) not in reviewed or path not in internal:
        return
    functions = [f for f in tree.body if isinstance(f, ast.FunctionDef) and f.lineno in internal[path]
                 and not f.decorator_list]
    frozen = {n.name: n for n in tree.body if isinstance(n, ast.ClassDef) and n.lineno in internal[path]
              and not n.bases and not n.keywords and len(n.decorator_list) == 1
              and expression(n.decorator_list[0], "dataclass(frozen=True)")
              and all(isinstance(s, ast.AnnAssign) and isinstance(s.target, ast.Name) for s in n.body)}
    if (not any(name.endswith("Contract") for name in frozen) or not import_name(tree, "dataclasses", "dataclass")
            or rebound(tree, "tuple") or not clean_module(tree, "subprocess")):
        return
    if not any(isinstance(c, ast.Call) and dotted(c.func) == "subprocess.run" and len(c.args) == 1
               and isinstance(c.args[0], ast.List) and [constant(x) for x in c.args[0].elts[:2]] == ["buf", "build"]
               and "--as-file-descriptor-set" in [constant(x) for x in c.args[0].elts]
               and any(k.arg == "check" and expression(k.value, "True") for k in c.keywords)
               for c in module_nodes(tree)):
        return
    readers = set(imported_readers(path, modules, reviewed, internal))
    if not readers:
        return
    for bridge in functions:
        if (bridge.name != "read_descriptor" or rebound(tree, bridge.name, original=bridge)
                or len(bridge.body) != 1 or not isinstance(bridge.body[0], ast.Try)):
            continue
        body = bridge.body[0]
        if (len(body.body) == 1 and not body.orelse and not body.finalbody
                and all(len(h.body) == 1 and isinstance(h.body[0], ast.Raise) for h in body.handlers)
                and any(statement_is(body.body[0], f"return {loader}(path)") for loader in readers)):
            readers.add(bridge.name)
    for fn in functions:
        if not isinstance(fn.returns, ast.Name) or not fn.returns.id.endswith("Contract"):
            continue
        name = fn.returns.id
        owner = frozen.get(name)
        if not owner or len(owner.body) != 2 or not isinstance(fn.body[-1], ast.Return):
            continue
        result = fn.body[-1].value
        if (not isinstance(result, ast.Call) or dotted(result.func) != name or len(result.args) != 2
                or result.keywords or any(n is not fn.body[-1] and isinstance(n, (ast.Return, ast.Yield, ast.YieldFrom))
                                         for n in function_body(fn))):
            continue
        if not statements_in(fn, [
                'files = [f for f in descriptor["file"] if isinstance(f, dict) and f.get("name") == SCHEMA]',
                'require(len(files) == 1 and files[0].get("package") == PACKAGE)', 'source = files[0]',
                'enums = source.get("enumType", [])', 'messages = source.get("messageType", [])']):
            continue
        annotations = {a.annotation for helper in functions for a in helper.args.args if dotted(a.annotation) == name}
        if not annotations or not only_use(tree, name, owner, annotations | {result.func, fn.returns}):
            continue
        reads = {c.func for c in module_nodes(tree) if isinstance(c, ast.Call) and dotted(c.func) == fn.name
                 and len(c.args) == 1 and not c.keywords and isinstance(c.args[0], ast.Call)
                 and dotted(c.args[0].func) in readers and len(c.args[0].args) == 1 and not c.args[0].keywords}
        if not reads or not only_use(tree, fn.name, fn, reads):
            continue
        kinds = set()
        for field, arg in zip(owner.body, result.args):
            ann = field.annotation
            if (field.value or not isinstance(ann, ast.Subscript) or not isinstance(ann.slice, ast.Tuple)
                    or len(ann.slice.elts) != 2):
                break
            kind = dotted(ann.slice.elts[0])
            if (kind == name or kind not in frozen or rebound(tree, kind, original=frozen[kind])
                    or not expression(ann, f"tuple[{kind}, ...]") or not typed_collection(fn, arg, kind)):
                break
            kinds.add(kind)
        if len(kinds) == 2:
            yield owner.lineno
