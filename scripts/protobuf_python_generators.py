# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Classify reviewed compiler inputs and their descriptor handoffs."""

import ast
from pathlib import PurePosixPath

from protobuf_python_calls import rebound
from protobuf_python_commands import clean_module, dotted
from protobuf_python_probes import assignment, constant, repository_root


def generator_roles(modules, reviewed, tests, users, entry, definitions, reachable, exposes):
    """Follow only reviewed code reached from guarded generator commands.

    A manifest input by itself proves neither execution nor isolation.
    Invalidate the whole import chain if another consumer can expose it.
    """
    from protobuf_python_roles import suite_helpers
    if users["*"]:
        return {}
    approved = {PurePosixPath(f) for f in reviewed} & modules.keys()
    isolated = {p for p in modules if tests[p] and not exposes(modules[p])
                and suite_helpers(p, tests[p], users, definitions(modules[p]))}
    approved = {p for p in approved if not exposes(modules[p]) and not any(
        d / "__init__.py" in modules for d in p.parents)}
    active = {}
    for path in approved:
        tree = modules[path]
        roots = [n for n in tree.body if entry(n)]
        if len(roots) == 1:
            active[path] = reachable(roots, definitions(tree))
    # Resolve sibling imports from proven entry points, including callbacks.
    commands = set(active)
    for path in approved - commands:
        defs = definitions(modules[path])
        roots = set()
        for caller in users[path.stem] & commands:
            if caller.parent != path.parent:
                continue
            tree = modules[caller]
            names = {n.id for root in active[caller] for n in ast.walk(root) if isinstance(n, ast.Name)}
            for stmt in tree.body:
                if isinstance(stmt, ast.ImportFrom) and stmt.module == path.stem and not stmt.level:
                    roots.update(defs[a.name] for a in stmt.names if not a.asname and a.name in names and defs.get(a.name))
                if isinstance(stmt, ast.Import) and any(a.name == path.stem and not a.asname for a in stmt.names):
                    roots.update(defs[n.attr] for root in active[caller] for n in ast.walk(root)
                                 if isinstance(n, ast.Attribute) and dotted(n.value) == path.stem and defs.get(n.attr))
        if roots:
            active[path] = reachable(roots, defs)
    while True:
        exposed = [p for p in active if users[p.stem] - active.keys() - isolated]
        if not exposed:
            break
        for path in exposed:
            del active[path]
    result = {}
    for path, reached in active.items():
        local = {n for n in reached if isinstance(n, ast.FunctionDef) and not n.decorator_list}
        result[path] = local | {child for fn in local for child in fn.body
                                if isinstance(child, ast.FunctionDef) and not child.decorator_list}
    return result


def descriptor_sites(tree, functions):
    """Identify the bounded Buf descriptor handoff, never arbitrary JSON reads."""
    if not clean_module(tree, "json"):
        return []
    uses = [n for n in ast.walk(tree) if isinstance(n, ast.Name) and n.id == "json"]
    loads = [n for n in ast.walk(tree) if isinstance(n, ast.Call) and dotted(n.func) == "json.loads"]
    if len(loads) != 1 or len(uses) != 2 or not any(isinstance(n, ast.Attribute)
            and n.attr == "JSONDecodeError" and n.value in uses for n in ast.walk(tree)):
        return []
    call = loads[0]
    if len(call.args) != 1 or not isinstance(call.args[0], ast.Call) or dotted(call.args[0].func) != "raw.decode":
        return []
    if {k.arg for k in call.keywords} != {"object_pairs_hook", "parse_constant"}:
        return []
    for fn in functions:
        if not descriptor_reader(fn, call):
            continue
        return [(n.end_lineno, n.end_col_offset - 4) for n in tree.body if isinstance(n, ast.Import)
                and len(n.names) == 1 and n.names[0].name == "json"] + [
                    (call.func.end_lineno, call.func.end_col_offset - 5)]
    return []


def descriptor_reader(fn, call):
    # Compare AST nodes. Docstrings or examples containing the same
    # statements cannot establish a bounded compiler handoff.
    def matches(node, source):
        return ast.dump(node) == ast.dump(ast.parse(source).body[0])

    def rejects(stmt, condition):
        return (isinstance(stmt, ast.If) and not stmt.orelse and len(stmt.body) == 1
                and isinstance(stmt.body[0], ast.Raise)
                and ast.dump(stmt.test) == ast.dump(ast.parse(condition, mode="eval").body))

    if len(fn.body) < 7:
        return False
    read, limit, decoder, shape, files, nonempty = fn.body[:6]
    if not (isinstance(decoder, ast.Try) and not decoder.orelse and not decoder.finalbody
            and len(decoder.body) == 1 and assignment(decoder.body[0])
            and decoder.body[0].value is call and decoder.body[0].targets[0].id == "descriptor"
            and all(len(h.body) == 1 and isinstance(h.body[0], ast.Raise) for h in decoder.handlers)):
        return False
    return (matches(read, "raw = stream.read(MAX_DESCRIPTOR_BYTES + 1)")
            and rejects(limit, "len(raw) > MAX_DESCRIPTOR_BYTES")
            and rejects(shape, "not isinstance(descriptor, dict) or set(descriptor) != {'file'}")
            and matches(files, "files = descriptor['file']")
            and rejects(nonempty, "not isinstance(files, list) or not files")
            and matches(fn.body[-1], "return descriptor")
            and sum(isinstance(n, ast.Return) for n in ast.walk(fn)) == 1)


def descriptor_import(path, modules, approved, name):
    tree = modules[path]
    for stmt in tree.body:
        if not isinstance(stmt, ast.ImportFrom) or not stmt.module or stmt.level:
            continue
        sibling = path.parent / (stmt.module + ".py")
        for symbol in stmt.names:
            if symbol.name != name or symbol.asname or rebound(tree, name, original=symbol):
                continue
            readers = [fn for fn in approved.get(sibling, ()) if fn.name == name]
            return bool(readers and descriptor_sites(modules[sibling], readers))
    return False


def inventory_path(node, inventories):
    if not isinstance(node, ast.Call) or dotted(node.func) != "Path" or len(node.args) != 1 or node.keywords:
        return False
    template = node.args[0]
    if not isinstance(template, ast.JoinedStr):
        return False
    # A placeholder can supply one component, never a directory tree.
    parts = []
    for part in template.values:
        if isinstance(part, ast.FormattedValue):
            if not isinstance(part.value, ast.Name) or part.format_spec or part.conversion != -1:
                return False
            parts.append("*")
        elif "*" in constant(part):
            return False
        else:
            parts.append(constant(part))
    pattern = "".join(parts).removesuffix(".native-api.json").split("/")
    if not parts or not parts[-1].endswith(".native-api.json"):
        return False
    for filename in inventories:
        actual = filename.removesuffix(".native-api.json").split("/")
        if len(actual) == len(pattern) and all(p in ("*", a) for p, a in zip(pattern, actual)):
            return True
    return False


def inventory_assignment(stmt, name):
    if not isinstance(stmt, ast.Assign) or len(stmt.targets) != 1:
        return None
    dest, data = stmt.targets[0], stmt.value
    if not isinstance(dest, ast.Subscript) or dotted(dest.value) != name or not isinstance(dest.slice, ast.Name):
        return None
    if not isinstance(data, ast.Call) or dotted(data.func) != "dict" or data.args:
        return None
    if [k.arg for k in data.keywords] != ["version", "schema", "root", "items"]:
        return None
    return dest if ast.unparse(data.keywords[0].value) == "1" else None


def inventory_builder(fn, inventories):
    # Only a fresh output map with a single versioned assignment may reach
    # the writer. The Rust verifier checks each reproduced inventory itself.
    first, last = fn.body[0], fn.body[-1]
    target = assignment(first)
    if not target or not isinstance(first.value, ast.Dict) or first.value.keys:
        return False
    if not isinstance(last, ast.Return) or dotted(last.value) != target.id or len(fn.args.args) != 1:
        return False
    loops = [n for n in fn.body if isinstance(n, ast.For)]
    if len(loops) != 1 or ast.unparse(loops[0].iter) != f"{fn.args.args[0].arg}['file']":
        return False
    loop = loops[0]
    dest = inventory_assignment(loop.body[-1], target.id)
    if not dest:
        return False
    paths = [n for n in loop.body if assignment(n) and assignment(n).id == dest.slice.id]
    if len(paths) != 1 or not inventory_path(paths[0].value, inventories):
        return False
    if rebound(fn, dest.slice.id, original=assignment(paths[0])):
        return False
    allowed = {target, last.value, dest.value}
    assertions = {f"require({dest.slice.id} not in {target.id})", f"require({target.id})"}
    for stmt in loop.body + fn.body:
        if isinstance(stmt, ast.Expr) and ast.unparse(stmt) in assertions:
            allowed.update(ast.walk(stmt))
    return not any((isinstance(n, ast.Name) and n.id == target.id and n not in allowed)
                   or (isinstance(n, ast.Return) and n is not last)
                   or isinstance(n, (ast.Yield, ast.YieldFrom)) for n in ast.walk(fn))


# Compare the complete write, including the value passed to dumps and the
# destination. Local variable names can vary without changing that flow.
WRITER = r"""
for destination, data in generate(reader(sys.stdin.buffer)).items():
    output = root / destination
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
"""


def writer_bindings(loop):
    if not isinstance(loop, ast.For):
        return {}
    template = ast.parse(WRITER).body[0]
    names = {"sys": "sys", "json": "json"}
    for expected, actual in zip(ast.walk(template), ast.walk(loop)):
        if isinstance(expected, ast.Name) and isinstance(actual, ast.Name):
            expected.id = names.setdefault(expected.id, actual.id)
    if len(set(names.values())) != len(names) or ast.dump(template) != ast.dump(loop):
        return {}
    return names


def inventory_sites(path, modules, approved, inventories, entry):
    tree = modules[path]
    if any(p.stem in {"json", "pathlib"} or {"json", "pathlib"}.intersection(p.parts) for p in modules):
        return []
    if not clean_module(tree, "json") or not clean_module(tree, "sys"):
        return []
    paths = [a for n in tree.body if isinstance(n, ast.ImportFrom) and n.module == "pathlib" and not n.level
             for a in n.names if a.name == "Path" and not a.asname]
    if len(paths) != 1 or rebound(tree, "Path", original=paths[0]) or rebound(tree, "dict"):
        return []
    guards = [n for n in tree.body if entry(n)]
    if len(guards) != 1 or len(guards[0].body) != 1:
        return []
    loop = guards[0].body[0]
    names = writer_bindings(loop)
    if not names or names["root"] not in repository_root(path, tree, modules):
        return []
    builders = [fn for fn in approved[path] if fn.name == names["generate"]]
    if len(builders) != 1 or not descriptor_import(path, modules, approved, names["reader"]):
        return []
    if not inventory_builder(builders[0], inventories):
        return []
    return [(n.end_lineno, n.end_col_offset - len("dumps")) for n in ast.walk(loop.body[-1])
            if isinstance(n, ast.Attribute) and dotted(n) == "json.dumps"]
