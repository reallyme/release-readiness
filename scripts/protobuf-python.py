# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Classify declarations without importing or running consumer code."""

import ast
from collections import defaultdict
from functools import cache
import json
from pathlib import Path, PurePosixPath
import re
import sys

# Isolated mode excludes the checked project from the module search path.
# Only the installed policy package supplies the role classifier.
sys.path.append(str(Path(__file__).resolve().parent))
from protobuf_python_entry import command_entry, command_roots, inventory_patterns
from protobuf_python_commands import command_metadata, dotted, json_consumers, resource_managers, stderr_paths
from protobuf_python_calls import bound_pattern, function_body, functions, local_calls_only, module_nodes, rebound
from protobuf_python_errors import local_error
from protobuf_python_readers import delegated_readers, parse_dispatch, transport_callbacks
from protobuf_python_process import entry
from protobuf_python_probes import probe_sources, static_text_sites
from protobuf_python_generators import generator_roles, descriptor_sites, inventory_sites
from protobuf_python_roles import command_scope, test_cases
from protobuf_python_qualification import qualify_programs
from protobuf_python_receivers import local_declarations, parameter_annotations
from protobuf_python_tools import collected_cases, fixture_literals, installed_example_calls, regex_positions, utf16_sites
from protobuf_python_cargo import reader_path, temporary_runners
from protobuf_python_build import descriptor_indexes, private_build_sites


def names(node):
    return {n.id for n in ast.walk(node) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)}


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


def calls(nodes):
    return [n for node in nodes for n in ast.walk(node) if isinstance(n, ast.Call)]


def unshadowed(tree, names):
    bound = [n.asname or n.name for n in module_nodes(tree) if isinstance(n, ast.alias)]
    if any(bound.count(name) != 1 for name in names):
        return False
    return not any(
        isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)) and n.id in names
        or isinstance(n, ast.arg) and n.arg in names
        or bound_pattern(n) in names
        or isinstance(n, (ast.ClassDef, *functions)) and n.name in names
        or isinstance(n, ast.alias) and n.asname in names and n.name != "plugin_pb2"
        or isinstance(n, ast.Attribute) and isinstance(n.ctx, (ast.Store, ast.Del))
        and dotted(n).split(".")[0] in names
        for n in module_nodes(tree)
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


def dependents(modules):
    # Index every potential consumer of an ambiguous module stem.
    users = defaultdict(set)
    for path, tree in modules.items():
        patterns = inventory_patterns(tree, modules)
        for node in module_nodes(tree):
            if isinstance(node, ast.ImportFrom):
                users[(node.module or "").split(".")[-1]].add(path)
                for alias in node.names:
                    users[alias.name].add(path)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    users[alias.name.split(".")[-1]].add(path)
            elif isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value.endswith(".py") and node not in patterns:
                users[PurePosixPath(node.value).stem].add(path)
            elif isinstance(node, ast.Call) and dotted(node.func).split(".")[-1] in ("import_module", "__import__"):
                if not node.args or not isinstance(node.args[0], ast.Constant) or not isinstance(node.args[0].value, str):
                    users["*"].add(path)
                else:
                    users[node.args[0].value.split(".")[-1]].add(path)
    return users


@cache
def exposes_names(tree):
    return any(isinstance(n, ast.Name) and n.id == "__all__"
               or isinstance(n, ast.alias) and n.name == "*" for n in module_nodes(tree))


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
            imports = [n for n in module_nodes(tree) if isinstance(n, ast.ImportFrom)
                       and (n.module or "").split(".")[-1] == path.stem]
            if not imports or any(isinstance(n, ast.Import) and any(a.name.split(".")[-1] == path.stem
                                  for a in n.names) for n in module_nodes(tree)):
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
    uses = [parents[n] for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == fn.name]
    return bool(uses) and all(isinstance(n, ast.Call) and dotted(n.func) == fn.name
                              and source_attribute(n, parents) for n in uses)


def source_quotes(tree, program, validators):
    parents = {child: n for n in module_nodes(tree) for child in ast.iter_child_nodes(n)}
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
    uses = [n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == "json"]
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


def ir_comparisons(tree):
    # An LLVM array type followed by its initializer cannot be a JSON
    # array. Restrict this to literal operands of equality comparisons.
    for node in module_nodes(tree):
        if not isinstance(node, ast.Compare) or len(node.ops) != 1 or not isinstance(node.ops[0], (ast.Eq, ast.NotEq)):
            continue
        other = node.comparators[0]
        operands = (other.body, other.orelse) if isinstance(other, ast.IfExp) else (other,)
        for value in operands:
            if (isinstance(value, ast.Constant) and isinstance(value.value, str)
                    and re.fullmatch(r"\[[0-9]+ x i[0-9]+\] (?:zeroinitializer|undef)", value.value)):
                yield value.lineno, value.col_offset


def regex_callbacks(tree, modules):
    if any(p.name == "re.py" or "re" in p.parts for p in modules) or not unshadowed(tree, {"re"}):
        return {}
    if any(isinstance(n, ast.alias) and n.name == "*" for n in module_nodes(tree)):
        return {}
    if not any(isinstance(n, ast.Import) and any(a.name == "re" and not a.asname for a in n.names) for n in tree.body):
        return {}
    patterns = {"re": 1}
    for n in tree.body:
        if (isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name)
                and isinstance(n.value, ast.Call) and dotted(n.value.func) == "re.compile"):
            name = n.targets[0].id
            if not rebound(tree, name, original=n.targets[0]):
                patterns[name] = 0
    return patterns


def classify(path, modules, tests, plugins, drivers, dependents_by_name, shapes, closed, internal, source):
    tree = modules[path]
    cases = tests[path]
    ignored = {line for node in cases for line in range(node.lineno, node.end_lineno + 1)}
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
    # Tests may load a command to exercise helpers. A test that is imported
    # in turn could carry its bindings back to a production module.
    isolated = not dependents_by_name["*"] and all(
        tests[user] and not (dependents_by_name[user.stem] - {user}) for user in users)
    standalone = isolated and not any(parent / "__init__.py" in modules for parent in path.parents)
    scope = program if plugin_role or path in drivers else suite
    # Each outside read vetoes the same name for every helper. Walk each statement only once.
    outside = {name for n in tree.body if n not in scope for name in names(n)} if scope and not external else set()
    private = list(internal.get(path, ()))
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and private_record(node, path, modules, users, shapes):
            private.append(node.lineno)
        if external or not isinstance(node, (ast.ClassDef, *functions)) or node.decorator_list:
            continue
        if node in program and local_error(node, program):
            private.append(node.lineno)
        if not isinstance(node, ast.FunctionDef) or defs.get(node.name) != node:
            continue
        if standalone and node in program and command_entry(node, roots, tree):
            private.append(node.lineno)
            continue
        if node in scope and node.name not in outside:
            private.append(node.lineno)
    patterns = regex_callbacks(tree, modules)
    for node in module_nodes(tree):
        if isinstance(node, ast.FunctionDef) and (node.lineno in private or (standalone and node in suite)):
            private.extend(n.lineno for n in function_body(node, declarations=True) if isinstance(n, ast.FunctionDef)
                           and not n.decorator_list and local_calls_only(node, n, patterns))
    quotes = regex_positions(tree, source) if "re" in patterns else []
    quotes.extend(ir_comparisons(tree))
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
        quotes.extend(source_quotes(tree, program, validators))
    return sorted(ignored), sorted(private), quotes


def main():
    sources, closed, shapes, commands, reviewed, inventories, generated, installed, *options = json.load(sys.stdin)
    # Only a complete, typed pair can enable either independent capability.
    signed, reader = options if len(options) == 2 and all(type(x) is bool for x in options) else (False, False)
    generated = set(map(PurePosixPath, generated))
    modules = {}
    for index, (filename, source) in enumerate(sources):
        try:
            modules[PurePosixPath(filename)] = ast.parse(source)
        except (SyntaxError, ValueError, RecursionError):
            # An unreadable consumer can re-export any other module. Report
            # the failing input without returning partial exemptions.
            json.dump({"invalid": index}, sys.stdout)
            return
    tests, plugins, drivers = {}, set(), set()
    collected = collected_cases(modules) if installed else {}
    if collected:
        collected.update(installed_example_calls(modules, collected))
    users = dependents(modules)
    if installed and collected:
        qualify_programs(modules, users, collected, references, reachable, signed=signed)
    for path, tree in modules.items():
        isolated = closed and not users["*"] and not (users[path.stem] - {path}) and not exposes_names(tree)
        tests[path] = test_cases(tree, path, isolated, modules)
        program = reachable((n for n in tree.body if entry(n)), references(tree))
        if plugin(tree, program):
            plugins.add(path)
        elif buf_driver(tree, program):
            drivers.add(path)
    eligible = command_roots(modules, commands, entry, references, exposes_names) if closed else {}
    internal, inputs = command_scope(modules, eligible, users, tests, references, exposes_names)
    # The installed wheel fixes package discovery even when the repository
    # also contains standalone test runners. Keep this evidence separate
    # from the command graph used for codecs, staging and generator roles.
    runners = {}
    if not closed and installed is True and collected:
        roots = command_roots(modules, (), entry, references, exposes_names)
        local, _ = command_scope(modules, roots, users, tests, references, exposes_names)
        runners = temporary_runners(modules, roots, users, local)
    approved, outputs = generator_roles(modules, reviewed, tests, users, entry, references, reachable,
                                        exposes_names, plugins) if closed else ({}, {})
    evidence = []
    for filename, source in sources:
        path = PurePosixPath(filename)
        tree = modules[path]
        if any(re.fullmatch("adapters?|wrappers?|facades?", p, re.I) for p in path.parts):
            evidence.append([[], [], [], [], [], [], [], [], utf16_sites(source, json_consumers(tree, [])), None])
            continue
        ignored, private, quotes = classify(path, modules, tests, plugins, drivers, users, shapes, closed, internal, source)
        private.extend(collected.get(path, ()))
        private.extend(runners.get(path, ()))
        if installed and collected and not exposes_names(tree):
            private.extend(local_declarations(tree))
        if path in approved:
            private.extend(n.lineno for n in approved[path])
            quotes.extend(descriptor_sites(tree, approved[path]))
            if inventories:
                quotes.extend(inventory_sites(path, modules, approved, inventories, entry, outputs))
        if closed and not exposes_names(tree):
            quotes.extend(fixture_literals(tree, path, modules, tests[path], users, references(tree)))
        if path in internal:
            quotes.extend(private_build_sites(path, modules, internal, reviewed, inventories, inputs))
        copies = []
        probes = probe_sources(path, modules, internal.get(path, ()), quotes, copies) if path in eligible else []
        if path in eligible:
            private.extend(transport_callbacks(path, modules, generated, internal))
            for fn, callback in delegated_readers(path, modules, generated, internal):
                quotes.append((fn.lineno, fn.col_offset))
                if callback:
                    private.append(fn.lineno)
            quotes.extend(stderr_paths(modules[path], modules))
            quotes.extend(command_metadata(path, modules, internal, tests, source))
        if reader:
            quotes.extend(reader_path(path, tree, users, source))
        quotes.extend(static_text_sites(tree))
        consumers = json_consumers(tree, quotes, tests[path])
        lines = source.split("\n")
        ignored = [i for i in ignored if lines[i - 1].strip() == "import json" or
                   any(n.lineno <= i <= n.end_lineno for n in tests[path])]
        offsets = utf16_sites(source, quotes)
        annotations = parameter_annotations(modules[path])
        managed = list(resource_managers(modules[path], modules, internal.get(path, ())))
        managed.extend(descriptor_indexes(path, modules, reviewed, internal))
        evidence.append([ignored, private, offsets, annotations, probes, managed, inputs.get(path, []), copies,
                         utf16_sites(source, consumers), parse_dispatch(path, tree)])
    json.dump(evidence, sys.stdout)


if __name__ == "__main__":
    main()
