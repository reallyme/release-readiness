# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Classify declarations without importing or running consumer code."""

import ast
from collections import defaultdict
import json
from pathlib import PurePosixPath
import re
import sys

functions = (ast.FunctionDef, ast.AsyncFunctionDef)
fixtures = {"setUp", "tearDown", "setUpClass", "tearDownClass", "asyncSetUp", "asyncTearDown"}


def assertion(node):
    if isinstance(node, ast.Assert):
        return True
    return (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
            and node.func.attr.startswith("assert") and isinstance(node.func.value, ast.Name)
            and node.func.value.id == "self")


# A callback used as a mock may return a value. Only returns from
# the discovered case itself make it a possible runtime API.
def returns_value(method):
    pending = list(method.body)
    while pending:
        node = pending.pop()
        if isinstance(node, (ast.ClassDef, *functions)):
            continue
        if isinstance(node, ast.Return) and node.value is not None:
            return True
        pending.extend(ast.iter_child_nodes(node))
    return False


def test_class(node):
    if node.decorator_list or node.keywords or len(node.bases) != 1:
        return False
    base = node.bases[0]
    if not (isinstance(base, ast.Attribute) and base.attr in ("TestCase", "IsolatedAsyncioTestCase")
            and isinstance(base.value, ast.Name) and base.value.id == "unittest"):
        return False
    methods = [m for m in node.body if not (isinstance(m, ast.Expr)
               and isinstance(m.value, ast.Constant) and isinstance(m.value.value, str))]
    if not all(isinstance(m, functions) for m in methods):
        return False
    tests = [m for m in methods if m.name.startswith("test_")]
    if not tests or not any(assertion(n) for n in ast.walk(node)):
        return False
    calls = {n.func.attr for m in tests for n in ast.walk(m)
             if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
             and isinstance(n.func.value, ast.Name) and n.func.value.id == "self"}
    for m in methods:
        if m.name not in fixtures and m not in tests and m.name not in calls:
            return False
        if m.decorator_list:
            if len(m.decorator_list) != 1 or not isinstance(m.decorator_list[0], ast.Name):
                return False
            if m.name in fixtures and m.decorator_list[0].id != "classmethod":
                return False
            if m.name not in fixtures and (m.name not in calls or m.decorator_list[0].id != "staticmethod"):
                return False
        defaults = [*m.args.defaults, *m.args.kw_defaults]
        if any(d is not None and not isinstance(d, (ast.Constant, ast.Name)) for d in defaults):
            return False
        if m in tests and returns_value(m):
            return False
    return True


def test_cases(tree, path):
    if not re.fullmatch(r"test_.+\.py|.+_test\.py", path.name):
        return set()
    bindings = [n for n in ast.walk(tree) if (
        isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store) and n.id == "unittest"
        or isinstance(n, (ast.ClassDef, *functions)) and n.name == "unittest"
        or isinstance(n, ast.Attribute) and isinstance(n.ctx, ast.Store)
        and isinstance(n.value, ast.Name) and n.value.id == "unittest"
        or isinstance(n, ast.alias) and (n.asname or n.name) in ("unittest", "*")
    )]
    unit = len(bindings) == 1 and isinstance(bindings[0], ast.alias)
    found = False
    tests = set()
    for node in tree.body:
        if isinstance(node, ast.Import) and unit and bindings[0] in node.names and bindings[0].name == "unittest":
            found = True
        if isinstance(node, functions) and node.name.startswith("test_") and not node.decorator_list:
            if (not node.args.defaults and not any(node.args.kw_defaults)
                    and any(isinstance(n, ast.Assert) for n in node.body)
                    and not returns_value(node)):
                tests.add(node)
        elif found and isinstance(node, ast.ClassDef) and test_class(node):
            tests.add(node)
    return tests


def names(node):
    return {n.id for n in ast.walk(node) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)}


def entry(node):
    return (isinstance(node, ast.If) and not node.orelse and isinstance(node.test, ast.Compare)
            and isinstance(node.test.left, ast.Name) and node.test.left.id == "__name__"
            and len(node.test.ops) == 1 and isinstance(node.test.ops[0], ast.Eq)
            and isinstance(node.test.comparators[0], ast.Constant)
            and node.test.comparators[0].value == "__main__")


def references(tree):
    # Follow local calls including callbacks, default arguments and fixtures
    # initialized at module scope. Ambiguous rebinding cannot prove ownership.
    defs = {}
    for node in tree.body:
        if isinstance(node, (ast.ClassDef, *functions)):
            bound = [node.name]
        elif isinstance(node, ast.Assign):
            bound = [t.id for t in node.targets if isinstance(t, ast.Name)]
        else:
            continue
        for key in bound:
            defs[key] = None if key in defs else node
    return defs


def reachable(roots, defs):
    reached = set()
    pending = list(roots)
    while pending:
        node = pending.pop()
        if node in reached:
            continue
        reached.add(node)
        pending.extend(defs[key] for key in names(node) if defs.get(key))
    return reached


def dotted(node):
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    return ".".join([node.id, *reversed(parts)]) if isinstance(node, ast.Name) else ""


def calls(nodes):
    return [n for node in nodes for n in ast.walk(node) if isinstance(n, ast.Call)]


def unshadowed(tree, names):
    bound = [n.asname or n.name for n in ast.walk(tree) if isinstance(n, ast.alias)]
    if any(bound.count(name) != 1 for name in names):
        return False
    return not any(
        isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)) and n.id in names
        or isinstance(n, ast.arg) and n.arg in names
        or isinstance(n, (ast.ClassDef, *functions)) and n.name in names
        or isinstance(n, ast.alias) and n.asname in names and n.name != "plugin_pb2"
        or isinstance(n, ast.Attribute) and isinstance(n.ctx, (ast.Store, ast.Del))
        and dotted(n).split(".")[0] in names
        for n in ast.walk(tree)
    )


def plugin(tree, program):
    modules = [alias.asname or alias.name for node in tree.body if isinstance(node, ast.ImportFrom)
               and not node.level and node.module == "google.protobuf.compiler"
               for alias in node.names if alias.name == "plugin_pb2"]
    if len(modules) != 1 or not unshadowed(tree, {modules[0], "sys"}):
        return False
    prefix = modules[0] + "."
    invoked = {dotted(call.func) for call in calls(program)}
    return ({prefix + "CodeGeneratorRequest.FromString", prefix + "CodeGeneratorResponse",
             "sys.stdin.buffer.read", "sys.stdout.buffer.write"} <= invoked
            and any(name.endswith(".SerializeToString") for name in invoked)
            and any(name.endswith(".file.add") for name in invoked))


def buf_driver(tree, program):
    if not unshadowed(tree, {"subprocess", "argparse", "tempfile"}):
        return False
    invoked = calls(program)
    tools = {dotted(n.func) for n in invoked}
    if not ({"argparse.ArgumentParser", "subprocess.run", "tempfile.TemporaryDirectory"} <= tools
            and any(name.endswith(".parse_args") for name in tools)):
        return False
    runners = {fn.name for fn in program if isinstance(fn, ast.FunctionDef) and fn.args.vararg
               and any(dotted(n.func) == "subprocess.run" and n.args
                       and dotted(n.args[0]) == fn.args.vararg.arg for n in calls([fn]))}
    for call in invoked:
        if dotted(call.func) in runners:
            args = [a.value for a in call.args if isinstance(a, ast.Constant)]
            if args[:2] == ["buf", "generate"] and "--template" in args:
                return True
    return False


def local_error(node, program):
    if not (isinstance(node, ast.ClassDef) and not node.decorator_list and not node.keywords
            and len(node.bases) == 1 and dotted(node.bases[0]) in {"ValueError", "RuntimeError", "Exception"}
            and all(isinstance(n, ast.Pass) or isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant)
                    and isinstance(n.value.value, str) for n in node.body)):
        return False
    return any(isinstance(n, ast.Raise) and n.exc and
               dotted(n.exc.func if isinstance(n.exc, ast.Call) else n.exc) == node.name
               for root in program for n in ast.walk(root))


def dependents(modules):
    # Index imports once. Ambiguous module stems intentionally collect all
    # consumers. File-based loading can also cross package boundaries.
    users = defaultdict(set)
    for path, tree in modules.items():
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                users[(node.module or "").split(".")[-1]].add(path)
                for alias in node.names:
                    users[alias.name].add(path)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    users[alias.name.split(".")[-1]].add(path)
            elif isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value.endswith(".py"):
                users[PurePosixPath(node.value).stem].add(path)
            elif isinstance(node, ast.Call) and dotted(node.func).split(".")[-1] in ("import_module", "__import__"):
                if not node.args or not isinstance(node.args[0], ast.Constant) or not isinstance(node.args[0].value, str):
                    users["*"].add(path)
                else:
                    users[node.args[0].value.split(".")[-1]].add(path)
    return users


def exposes_names(tree):
    return any(isinstance(n, ast.Name) and n.id == "__all__"
               or isinstance(n, ast.alias) and n.name == "*" for n in ast.walk(tree))


def private_record(node, path, modules, peers, shapes):
    # A frozen intermediate value may be shared by private functions in
    # the same unpublished package. Re-exports and public signatures veto it.
    if not (isinstance(node, ast.ClassDef) and not node.bases and not node.keywords
            and len(node.decorator_list) == 1 and all(isinstance(n, ast.AnnAssign)
            or isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant) for n in node.body)):
        return False
    attr = node.decorator_list[0]
    if not (isinstance(attr, ast.Call) and dotted(attr.func) == "dataclass" and not attr.args
            and len(attr.keywords) == 1 and attr.keywords[0].arg == "frozen"
            and isinstance(attr.keywords[0].value, ast.Constant) and attr.keywords[0].value.value is True
            and path.parent / "__init__.py" in modules):
        return False
    fields = {n.target.id.replace("_", "").lower() for n in node.body
              if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name)}
    if not fields or ",".join(sorted(fields)) in shapes:
        return False
    if not any(isinstance(n, ast.ImportFrom) and n.module == "dataclasses" and not n.level
               and any(a.name == "dataclass" and not a.asname for a in n.names) for n in modules[path].body):
        return False
    used = False
    for peer in peers | {path}:
        tree = modules[peer]
        if peer != path:
            imports = [n for n in ast.walk(tree) if isinstance(n, ast.ImportFrom)
                       and (n.module or "").split(".")[-1] == path.stem]
            if not imports or any(isinstance(n, ast.Import) and any(a.name.split(".")[-1] == path.stem
                                  for a in n.names) for n in ast.walk(tree)):
                return False
            if not any(a.name in (node.name, "*") for n in imports for a in n.names):
                continue
        if peer.parent != path.parent or peer.name == "__init__.py" or exposes_names(tree):
            return False
        for item in tree.body:
            if isinstance(item, ast.ImportFrom):
                if any(a.name == node.name and a.asname for a in item.names):
                    return False
                continue
            if any(isinstance(n, ast.Attribute) and n.attr == node.name for n in ast.walk(item)):
                return False
            if node.name not in names(item):
                continue
            if not isinstance(item, functions) or not item.name.startswith("_") or item.decorator_list:
                return False
            used = True
    return used


def source_attribute(expr, parents):
    parent = parents.get(expr)
    if not isinstance(parent, ast.BinOp) or not isinstance(parent.op, ast.Add) or parent.right != expr:
        return False
    left = parent.left
    while isinstance(left, ast.BinOp) and isinstance(left.op, ast.Add):
        left = left.right
    if not isinstance(left, ast.Constant) or not isinstance(left.value, str):
        return False
    outer = parents.get(parent)
    if left.value == "#[error(":
        return (isinstance(outer, ast.BinOp) and isinstance(outer.op, ast.Add)
                and isinstance(outer.right, ast.Constant) and outer.right.value in (")]", ")]\n"))
    if left.value not in (" = ", "rename = ", "rename_all = ", "default = ", "deserialize_with = "):
        return False
    return (isinstance(outer, ast.List) or isinstance(outer, ast.Call)
            and isinstance(outer.func, ast.Attribute) and outer.func.attr == "append")


def string_validators(tree):
    # Only a local scalar validator that checks a full regular expression
    # and returns its input can justify quoting a source identifier.
    if not unshadowed(tree, {"re"}):
        return set()
    guards = set()
    for fn in tree.body:
        if not (isinstance(fn, ast.FunctionDef) and len(fn.args.args) == 1 and not fn.decorator_list
                and len(fn.body) == 1 and isinstance(fn.body[0], ast.If)):
            continue
        branch = fn.body[0]
        if (isinstance(branch.test, ast.UnaryOp) and isinstance(branch.test.op, ast.Not)
                and dotted(branch.test.operand) == fn.args.args[0].arg
                and len(branch.body) == 1 and isinstance(branch.body[0], ast.Raise)):
            guards.add(fn.name)
    validators = set()
    for fn in tree.body:
        if not (isinstance(fn, ast.FunctionDef) and len(fn.args.args) == 2 and not fn.decorator_list
                and len(fn.body) == 2 and isinstance(fn.body[0], ast.Expr) and isinstance(fn.body[1], ast.Return)):
            continue
        value, pattern = [a.arg for a in fn.args.args]
        guard = fn.body[0].value
        if not (isinstance(guard, ast.Call) and dotted(guard.func) in guards
                and len(guard.args) == 1 and dotted(fn.body[1].value) == value):
            continue
        check = guard.args[0]
        if (isinstance(check, ast.Call) and dotted(check.func) == "re.fullmatch"
                and [dotted(a) for a in check.args] == [pattern, value]):
            validators.add(fn.name)
    return validators


def checked_string(call, validators):
    return (isinstance(call, ast.Call) and dotted(call.func) in validators
            and len(call.args) == 2 and not call.keywords
            and isinstance(call.args[1], ast.Constant) and isinstance(call.args[1].value, str))


def quoted_scalar(call, parents, tree, validators):
    if len(call.args) != 1 or call.keywords:
        return False
    arg = call.args[0]
    if source_attribute(call, parents):
        if checked_string(arg, validators):
            return True
        # Error attributes validate the string on the preceding statement.
        statement = call
        while not isinstance(statement, ast.stmt):
            statement = parents[statement]
        body = getattr(parents[statement], "body", [])
        if statement not in body or not body.index(statement):
            return False
        before = body[body.index(statement) - 1]
        return (isinstance(before, ast.Expr) and checked_string(before.value, validators)
                and dotted(arg) and dotted(arg) == dotted(before.value.args[0]))
    ret = parents[call]
    fn = parents[ret]
    if not (isinstance(ret, ast.Return) and isinstance(fn, ast.FunctionDef)
            and len(fn.body) == 1 and checked_string(arg, validators)):
        return False
    uses = [parents[n] for n in ast.walk(tree) if isinstance(n, ast.Name) and n.id == fn.name]
    return bool(uses) and all(isinstance(n, ast.Call) and dotted(n.func) == fn.name
                              and source_attribute(n, parents) for n in uses)


def source_quotes(tree, program, validators):
    parents = {child: n for n in ast.walk(tree) for child in ast.iter_child_nodes(n)}
    positions = []
    for n in calls(program):
        if not checked_string(n, validators):
            continue
        pattern = n.args[1]
        # A quantified character class in a regex argument is not an array.
        if re.fullmatch(r"\[[0-9A-Za-z_-]+\][+*?](?:\|?\[[0-9A-Za-z_-]+\][+*?]?)*", pattern.value):
            positions.append((pattern.lineno, pattern.col_offset + 1))
    imports = [n for n in tree.body if isinstance(n, ast.Import) and len(n.names) == 1
               and n.names[0].name == "json" and not n.names[0].asname]
    uses = [n for n in ast.walk(tree) if isinstance(n, ast.Name) and n.id == "json"]
    if len(imports) != 1 or not uses or not unshadowed(tree, {"json"}):
        return positions
    for use in uses:
        attr = parents[use]
        call = parents.get(attr)
        owner = use
        while owner in parents and parents[owner] is not tree:
            owner = parents[owner]
        if owner not in program:
            return positions
        if not (isinstance(call, ast.Call) and call.func == attr and dotted(attr) == "json.dumps"
                and quoted_scalar(call, parents, tree, validators)):
            return positions
    # Python 3.9 records positions on Import but not on its alias nodes.
    positions.append((imports[0].end_lineno, imports[0].end_col_offset - len("json")))
    for use in uses:
        attr = parents[use]
        positions.append((attr.end_lineno, attr.end_col_offset - len(attr.attr)))
    return positions


def classify(path, modules, tests, plugins, drivers, dependents_by_name, shapes, closed):
    tree = modules[path]
    cases = tests[path]
    ignored = set()
    for node in cases:
        ignored.update(range(node.lineno, node.end_lineno + 1))
    if cases and not any("json" in names(n) for n in tree.body if n not in cases):
        for node in tree.body:
            if isinstance(node, ast.Import) and len(node.names) == 1 and node.names[0].name == "json":
                ignored.add(node.lineno)
    if not closed or exposes_names(tree):
        return sorted(ignored), [], []
    defs = references(tree)
    roots = {n for n in tree.body if entry(n)}
    program = reachable(roots, defs)
    suite = reachable(cases, defs)
    plugin_role = path in plugins
    users = (dependents_by_name[path.stem] | dependents_by_name["*"]) - {path}
    external = any(not (plugin_role and p in plugins | drivers) and
                   (not tests[p] or exposes_names(modules[p]) or any(
                       isinstance(n, (ast.ClassDef, *functions)) and n not in tests[p]
                       for n in modules[p].body)) for p in users)
    private = []
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and private_record(node, path, modules, users, shapes):
            private.append(node.lineno)
        if external or not isinstance(node, (ast.ClassDef, *functions)) or node.decorator_list:
            continue
        if node in program and local_error(node, program):
            private.append(node.lineno)
        if not isinstance(node, ast.FunctionDef) or defs.get(node.name) != node:
            continue
        scope = program if plugin_role or path in drivers else suite
        if node in scope and not any(node.name in names(other) for other in tree.body if other not in scope):
            private.append(node.lineno)
    quotes = []
    if plugin_role and not external:
        validators = string_validators(tree)
        for source in plugins - {path}:
            if path in dependents_by_name[source.stem] and source.parent == path.parent:
                # A sibling plugin may load an explicitly named validator.
                bindings = {a.id for assign in tree.body if isinstance(assign, ast.Assign)
                            and isinstance(assign.value, ast.Tuple) and isinstance(assign.targets[0], ast.Tuple)
                            for a, b in zip(assign.targets[0].elts, assign.value.elts)
                            if isinstance(a, ast.Name) and isinstance(b, ast.Attribute) and a.id == b.attr}
                validators.update((string_validators(modules[source]) & bindings) - defs.keys())
        quotes = source_quotes(tree, program, validators)
    return sorted(ignored), sorted(private), quotes


def main():
    sources, closed, shapes = json.load(sys.stdin)
    modules = {}
    for filename, source in sources:
        try:
            modules[PurePosixPath(filename)] = ast.parse(source)
        except (SyntaxError, ValueError, RecursionError):
            closed = False
    tests, plugins, drivers = {}, set(), set()
    for path, tree in modules.items():
        tests[path] = test_cases(tree, path)
        program = reachable((n for n in tree.body if entry(n)), references(tree))
        if plugin(tree, program):
            plugins.add(path)
        elif buf_driver(tree, program):
            drivers.add(path)
    users = dependents(modules)
    evidence = []
    for filename, source in sources:
        path = PurePosixPath(filename)
        if path not in modules or any(re.fullmatch("adapters?|wrappers?|facades?", p, re.I) for p in path.parts):
            evidence.append([[], [], [], []])
            continue
        ignored, private, quotes = classify(path, modules, tests, plugins, drivers, users, shapes, closed)
        lines = source.split("\n")
        ignored = [i for i in ignored if lines[i - 1].strip() == "import json" or
                   any(n.lineno <= i <= n.end_lineno for n in tests[path])]
        # CPython reports byte columns, while the source scanner uses UTF-16.
        offsets = []
        for line, column in quotes:
            prefix = "\n".join(lines[:line - 1]) + ("\n" if line > 1 else "")
            prefix += lines[line - 1].encode()[:column].decode()
            offsets.append(len(prefix.encode("utf-16-le")) // 2)
        annotations = [[node.lineno, dotted(arg.annotation).split(".")[-1]]
                       for node in ast.walk(modules[path]) if isinstance(node, functions)
                       for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs)
                       if isinstance(arg.annotation, (ast.Name, ast.Attribute))]
        evidence.append([ignored, private, offsets, annotations])
    json.dump(evidence, sys.stdout)


if __name__ == "__main__":
    main()
