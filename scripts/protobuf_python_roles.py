# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Identify Python test cases and process entry points from the parsed module."""

import ast
import re
import tarfile

from protobuf_python_tools import command_statuses, reflective_access
from protobuf_python_receivers import command_receivers, forwarded_state, membership_property
from protobuf_python_process import mock_assertion, runtime_hooks, sibling_calls, suite_helpers
from protobuf_python_errors import exception_reasons, fixture_default, fixture_members
from protobuf_python_entry import namespace_target, parent_imports, temporary_owner, unpacked_maps
from protobuf_python_commands import clean_module, dotted, json_validation_hooks, managed_calls, worker_inputs
from protobuf_python_calls import binding, called_members, command_uses, function_body, functions, module_nodes, module_reads, rebound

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
    return any(isinstance(n, ast.Return) and n.value is not None for n in function_body(method))

def fixture_data(node):
    return (isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name)
            and not node.targets[0].id.startswith("__") and isinstance(node.value, ast.Constant)
            and isinstance(node.value.value, str))

def test_references(methods, tests, isolated):
    # Follow only direct instance calls. A reference to a method as a value
    # or an unused cycle cannot turn an unrelated API into a fixture.
    by_name = {m.name: m for m in methods}
    pending = list(tests)
    if isolated:
        pending.extend(m for m in methods if m.name in fixtures)
    seen, called, reads = set(), set(), set()
    while pending:
        method = pending.pop()
        if method in seen:
            continue
        seen.add(method)
        for n in ast.walk(method):
            if (isinstance(n, ast.Attribute) and isinstance(n.ctx, ast.Load)
                    and isinstance(n.value, ast.Name) and n.value.id == "self"):
                reads.add(n.attr)
            if (isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
                    and isinstance(n.func.value, ast.Name) and n.func.value.id == "self"):
                called.add(n.func.attr)
                if isolated and n.func.attr in by_name:
                    pending.append(by_name[n.func.attr])
    return called, reads

def test_class(node, isolated, members, mocks):
    if node.decorator_list or node.keywords or len(node.bases) != 1:
        return False
    base = node.bases[0]
    if not (isinstance(base, ast.Attribute) and base.attr in ("TestCase", "IsolatedAsyncioTestCase")
            and isinstance(base.value, ast.Name) and base.value.id == "unittest"):
        return False
    methods = [m for m in node.body if not (isinstance(m, ast.Expr)
               and isinstance(m.value, ast.Constant) and isinstance(m.value.value, str))]
    data = [n for n in methods if isolated and fixture_data(n)]
    methods = [m for m in methods if not (isolated and fixture_data(m))]
    if not all(isinstance(m, functions) for m in methods):
        return False
    tests = [m for m in methods if m.name.startswith("test_")]
    if not tests or not (any(assertion(n) for n in ast.walk(node)) or mocks and any(mock_assertion(m) for m in tests)):
        return False
    calls, reads = test_references(methods, tests, isolated)
    names = [m.name for m in methods] + [n.targets[0].id for n in data]
    if len(set(names)) != len(names) or any(n.targets[0].id not in reads for n in data):
        return False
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
        if any(not fixture_default(d, members) for d in defaults):
            return False
        if m in tests and returns_value(m):
            return False
    return True


def test_cases(tree, path, isolated, modules):
    if not re.fullmatch(r"test_.+\.py|.+_test\.py", path.name):
        return set()
    members = fixture_members(tree, path, modules) if isolated else set()
    bindings = [n for n in module_nodes(tree) if (
        isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store) and n.id == "unittest"
        or isinstance(n, (ast.ClassDef, *functions)) and n.name == "unittest"
        or isinstance(n, ast.Attribute) and isinstance(n.ctx, ast.Store)
        and isinstance(n.value, ast.Name) and n.value.id == "unittest"
        or isinstance(n, ast.alias) and (n.asname or n.name) in ("unittest", "*")
    )]
    unit = len(bindings) == 1 and isinstance(bindings[0], ast.alias)
    patches = [a for n in tree.body if isinstance(n, ast.ImportFrom) and n.module == "unittest.mock"
               and not n.level for a in n.names if a.name == "patch" and not a.asname]
    mocks = (isolated and len(patches) == 1 and not rebound(tree, "patch", original=patches[0])
             and not any(p.stem == "unittest" or "unittest" in p.parts for p in modules))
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
        elif found and isinstance(node, ast.ClassDef) and test_class(node, isolated, members, mocks):
            tests.add(node)
    return tests


def counter_state(node):
    # Only zero-initialized, incremented integer counters. A default
    # dataclass with constructor-supplied fields may represent a contract.
    fields = set()
    for member in node.body:
        if isinstance(member, ast.FunctionDef):
            continue
        if not (isinstance(member, ast.AnnAssign) and isinstance(member.target, ast.Name)
                and isinstance(member.annotation, ast.Name) and member.annotation.id == "int"
                and isinstance(member.value, ast.Constant) and type(member.value.value) is int and member.value.value == 0):
            return False
        fields.add(member.target.id)
    increments = {n.target.attr for n in ast.walk(node) if isinstance(n, ast.AugAssign) and isinstance(n.op, ast.Add)
                  and isinstance(n.target, ast.Attribute) and isinstance(n.target.value, ast.Name) and n.target.value.id == "self"}
    return bool(fields) and fields == increments


def computed_property(method, fields):
    if not (isinstance(method, ast.FunctionDef) and len(method.decorator_list) == 1
            and isinstance(method.decorator_list[0], ast.Name) and method.decorator_list[0].id == "property"
            and len(method.args.args) == 1 and method.args.args[0].arg == "self" and len(method.body) == 1
            and isinstance(method.body[0], ast.Return)
            and isinstance(method.body[0].value, (ast.BinOp, ast.Compare, ast.IfExp))):
        return False
    for node in ast.walk(method.body[0]):
        if isinstance(node, ast.Attribute) and (not isinstance(node.value, ast.Name)
                                                or node.value.id != "self" or node.attr not in fields):
            return False
        if isinstance(node, ast.Name) and node.id != "self" or isinstance(node, (ast.Call, ast.Lambda, ast.NamedExpr)):
            return False
    return True


def derived_fields(tree, owners):
    for owner in owners:
        if not isinstance(owner, ast.ClassDef) or not owner.decorator_list:
            continue
        fields = {n.target.id for n in owner.body if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name)}
        for method in owner.body:
            if computed_property(method, fields) or membership_property(tree, method, fields):
                fields.add(method.name)
                yield method


def archive_streams(fn):
    # The file object is a local adapter only when the standard library
    # consumes its sole construction and the receiver stays inside it.
    owners = [n for n in fn.body if isinstance(n, ast.ClassDef) and not (n.bases or n.keywords or n.decorator_list)]
    if not owners:
        return
    calls = [item.context_expr for n in function_body(fn) if isinstance(n, ast.With) for item in n.items
             if isinstance(item.context_expr, ast.Call) and dotted(item.context_expr.func) == "tarfile.open"]
    readers = {kw.value.func for call in calls for kw in call.keywords
               if kw.arg == "fileobj" and isinstance(kw.value, ast.Call)}
    for owner in owners:
        if rebound(fn, owner.name, original=owner) or any(
                isinstance(n, (ast.Global, ast.Nonlocal)) and owner.name in n.names for n in ast.walk(fn)):
            continue
        uses = [n for n in ast.walk(fn) if isinstance(n, ast.Name) and n.id == owner.name]
        if len(uses) != 1 or uses[0] not in readers or len(owner.body) != 2:
            continue
        init, read = owner.body
        if not all(isinstance(m, ast.FunctionDef) and not m.decorator_list and m.args.args
                   and m.args.args[0].arg == "self" and not m.args.posonlyargs
                   and not (m.args.vararg or m.args.kwarg or m.args.kwonlyargs) for m in owner.body):
            continue
        if init.name != "__init__" or read.name != "read" or len(read.args.args) != 2:
            continue
        attrs = {n.value for n in ast.walk(owner) if isinstance(n, ast.Attribute)
                 and n.attr != "read" and not n.attr.startswith("__")}
        if any(isinstance(n, ast.Name) and (n.id == "__class__" or n.id == "self" and n not in attrs)
               for n in ast.walk(owner)):
            continue
        if any(isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "read"
               and isinstance(n.func.value, ast.Attribute) and dotted(n.func.value.value) == "self"
               for n in function_body(read)):
            yield owner
            yield read


def archive_reader(tree, owner):
    # Resolve the existing standard-library interface in this isolated
    # interpreter. Never import a class or execute a hook from the project.
    if len(owner.bases) != 1 or dotted(owner.bases[0]) != "tarfile.TarInfo" or owner.keywords or owner.decorator_list:
        return
    if rebound(tree, owner.name, original=owner) or rebound(tree, "super") or rebound(tree, "classmethod"):
        return
    consumers = {kw.value for call in module_nodes(tree) if isinstance(call, ast.Call) and dotted(call.func) == "tarfile.open"
                 for kw in call.keywords if kw.arg == "tarinfo"}
    annotations = {m.returns for m in owner.body if isinstance(m, ast.FunctionDef)}
    refs = {n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == owner.name}
    if not refs & consumers or refs - consumers - annotations:
        return
    overrides = []
    for method in owner.body:
        if not isinstance(method, ast.FunctionDef) or method.name not in vars(tarfile.TarInfo):
            return
        base = vars(tarfile.TarInfo)[method.name]
        if isinstance(base, classmethod):
            if [dotted(d) for d in method.decorator_list] != ["classmethod"]:
                return
        elif method.decorator_list or not callable(base):
            return
        if not any(isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
                   and n.func.attr == method.name and isinstance(n.func.value, ast.Call)
                   and dotted(n.func.value.func) == "super" and not n.func.value.args
                   for n in function_body(method)):
            return
        overrides.append(method)
    return [owner, *overrides]


def private_helper(tree, node):
    if isinstance(node, ast.FunctionDef):
        return not node.decorator_list and not getattr(node, "type_params", ())
    if not isinstance(node, ast.ClassDef) or node.keywords:
        return False
    # Enums, public framework types and arbitrary decorators can define
    # external interfaces even if their only direct caller is a command.
    if node.bases and not (len(node.bases) == 1 and isinstance(node.bases[0], ast.Name)
                           and node.bases[0].id in {"Exception", "RuntimeError", "ValueError"}):
        return False
    if node.bases and not node.decorator_list and all(
            isinstance(n, ast.Pass) or isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant)
            and isinstance(n.value.value, str) for n in node.body):
        return True
    if node.decorator_list:
        imports = [item for n in tree.body if isinstance(n, ast.ImportFrom)
                   and n.module == "dataclasses" and not n.level for item in n.names
                   if item.name == "dataclass" and not item.asname]
        if len(node.decorator_list) != 1 or len(imports) != 1 or any(
                (isinstance(n, ast.alias) and n not in imports and (n.asname or n.name) == "dataclass")
                or (isinstance(n, ast.Name) and n.id == "dataclass" and isinstance(n.ctx, ast.Store))
                or (isinstance(n, (*functions, ast.ClassDef)) and n.name == "dataclass") for n in module_nodes(tree)):
            return False
        decorator = node.decorator_list[0]
        if isinstance(decorator, ast.Name) and decorator.id == "dataclass":
            return counter_state(node)
        if not (isinstance(decorator, ast.Call) and isinstance(decorator.func, ast.Name)
                and decorator.func.id == "dataclass" and not decorator.args
                and len(decorator.keywords) == 1 and decorator.keywords[0].arg == "frozen"
                and isinstance(decorator.keywords[0].value, ast.Constant)
                and decorator.keywords[0].value.value is True):
            return False
    return any(isinstance(n, (ast.FunctionDef, ast.AnnAssign)) for n in node.body)


def positional_helper(node, internal):
    if not isinstance(node, ast.FunctionDef) or node.lineno not in internal or node.returns or node.decorator_list:
        return False
    args = node.args
    return (bool(args.args) and not (args.vararg or args.kwarg or args.kwonlyargs or args.defaults or args.posonlyargs)
            and all(not arg.annotation for arg in args.args))


def calculation_dependencies(fn):
    # Limit the whole call tree to local numeric expressions. An attribute
    # lookup, container read, free variable or indirect call loses this proof.
    nodes = tuple(n for statement in fn.body for n in ast.walk(statement))
    if not any(isinstance(n, ast.BinOp) for n in nodes) or not any(isinstance(n, ast.Return) for n in nodes):
        return None
    local = {arg.arg for arg in fn.args.args}
    local.update(n.id for n in nodes if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store))
    calls = {n.func for n in nodes if isinstance(n, ast.Call)}
    if any(not isinstance(n, ast.Name) or n.id in local for n in calls):
        return None
    for n in nodes:
        if isinstance(n, ast.Constant) and n.value is not None and type(n.value) not in (int, float):
            return None
        if isinstance(n, ast.Name) and n not in calls and n.id not in local:
            return None
        if not isinstance(n, (ast.Assign, ast.AugAssign, ast.If, ast.While, ast.Return, ast.Name, ast.Tuple,
                              ast.Constant, ast.BinOp, ast.UnaryOp, ast.BoolOp, ast.Compare, ast.Call,
                              ast.operator, ast.unaryop, ast.boolop, ast.cmpop, ast.expr_context)):
            return None
    return {n.id for n in calls}


def calculation_inputs(tree, helpers):
    # Only direct positional calls are evidence. A callback registration,
    # alias or redefinition must not turn an RPC into a local calculation.
    available = set()
    pending, inputs = {}, {}
    for fn in helpers:
        dependencies = calculation_dependencies(fn)
        if dependencies is None or rebound(tree, fn.name, original=fn):
            continue
        refs = {n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == fn.name}
        direct = [n for n in module_nodes(tree) if isinstance(n, ast.Call) and n.func in refs]
        if not direct or len(direct) != len(refs):
            continue
        if any(call.keywords or len(call.args) != len(fn.args.args)
               or any(not numeric_operand(a) for a in call.args) for call in direct):
            continue
        pending[fn] = dependencies
        inputs[fn] = {arg.arg for arg in fn.args.args}
        inputs[fn].update(a.id for call in direct for a in call.args if isinstance(a, ast.Name))
    dependencies = set().union(*pending.values())
    for name in dependencies & {"abs", "divmod", "max", "min", "pow"}:
        if not rebound(tree, name):
            available.add(name)
    while pending:
        ready = [fn for fn in pending if pending[fn] <= available]
        if not ready:
            break
        for fn in ready:
            del pending[fn]
            available.add(fn.name)
            for name in sorted(inputs[fn]):
                yield fn.lineno, name


def numeric_operand(node):
    return isinstance(node, ast.Name) or isinstance(node, ast.Constant) and type(node.value) in (int, float)


def local_inputs(tree, internal, guards, users, isolated):
    if reflective_access(tree):
        return
    helpers = [node for node in tree.body if positional_helper(node, internal)]
    if helpers and not users:
        yield from calculation_inputs(tree, helpers)
    if helpers and users <= isolated:
        yield from worker_inputs(tree, next(iter(guards)), helpers, internal)


def command_bindings(modules, definitions, exposes, isolated, roots):
    files, bindings = {}, {}
    for path in modules:
        files[path.stem] = None if path.stem in files else path
    for path, tree in modules.items():
        if (not files[path.stem] or exposes(tree) or any(p / "__init__.py" in modules for p in path.parents)
                or any(part.lower() in {"adapter", "adapters", "facade", "facades", "wrapper", "wrappers"}
                       for part in path.parts)):
            continue
        directories = {path.parent}
        if path in isolated and parent_imports(tree):
            directories.add(path.parent.parent)
        bound = {key: (path, node) for key, node in definitions(tree).items() if node}
        for node in module_nodes(tree):
            if not isinstance(node, ast.ImportFrom) or node.level or not node.module:
                continue
            target = namespace_target(node.module, path, roots, files, directories)
            if target is None:
                continue
            for item in node.names:
                key = item.asname or item.name
                bound[key] = None if key in bound else (target, item.name)
        bindings[path] = bound
    return bindings


def tool_references(bindings, seeds):
    reached, seen = {}, set()
    pending = list(seeds)
    while pending:
        path, node = pending.pop()
        if path not in bindings or (path, node) in seen:
            continue
        seen.add((path, node))
        if isinstance(node, str):
            if edge := bindings[path].get(node):
                pending.append(edge)
            continue
        reached.setdefault(path, set()).add(node)
        for use in module_reads(node):
            if edge := bindings[path].get(use.id):
                pending.append(edge)
    return reached


def command_scope(modules, roots, users, tests, definitions, exposes):
    if not roots or users["*"]:
        return {}, {}
    isolated = {p for p in modules if not exposes(modules[p]) and suite_helpers(p, tests[p], users, definitions(modules[p]))}
    bindings = command_bindings(modules, definitions, exposes, isolated, {p.parent for p in roots})
    reached = tool_references(bindings, ((path, n) for path in roots for n in roots[path]))
    calls = sibling_calls(modules, roots, users, isolated, bindings, reached)
    for path, nodes in tool_references(bindings, calls).items():
        reached.setdefault(path, set()).update(nodes)
    # Tests can exercise extra branches of an established tool. They
    # cannot turn an otherwise unrelated library into a private tool.
    suite = tool_references(bindings, ((p, n) for p in isolated for n in tests[p]))
    for path in reached:
        reached[path].update(suite.get(path, ()))
    # Start with every consumer outside the proven invocation graph and
    # propagate the veto through imports, including cycles and re-exports.
    external = set(modules) - set(reached) - isolated
    imports = {}
    for path in reached:
        for parent in users[path.stem]:
            imports.setdefault(parent, set()).add(path)
    pending = list(external)
    while pending:
        parent = pending.pop()
        for child in imports.get(parent, ()):
            if child not in external:
                external.add(child)
                pending.append(child)
    # A callback or alias outside the command can expose individual bindings.
    # Only veto what escapes, keeping unrelated implementation helpers private.
    exposed = {}
    for path in reached:
        for node in modules[path].body:
            if node in reached[path]:
                continue
            # Unused declarations remain governed. Within a closed tool,
            # calling a helper is not the same as exporting its binding.
            destinations = {n.func for n in ast.walk(node) if isinstance(n, ast.Call)}
            catches = {n.type for n in ast.walk(node) if isinstance(n, ast.ExceptHandler)}
            for use in ast.walk(node):
                if isinstance(use, ast.Name) and use not in destinations and isinstance(use.ctx, ast.Load):
                    target = binding(bindings, path, use.id)
                    if target and not (use in catches and isinstance(target[1], ast.ClassDef)
                                       and len(target[1].bases) == 1
                                       and dotted(target[1].bases[0]) in {"Exception", "RuntimeError", "ValueError"}):
                        exposed.setdefault(target[0], set()).add(target[1])
    consumed = {p: unpacked_maps(modules[p]) for p in reached}
    if not any(p.stem == "json" or "json" in p.parts for p in modules):
        for path in reached:
            consumed[path].update(json_validation_hooks(modules[path]))
    direct, escaped = command_uses(bindings, reached, exposed, modules, consumed)
    shadowed = any(path.name == "dataclasses.py" or "dataclasses" in path.parts for path in modules)
    resources = {"contextlib", "pathlib", "tempfile", "sys"}
    standard = not any(resources.intersection((*p.parts, p.stem)) for p in modules)
    candidates = {p: {n for n in nodes - exposed.get(p, set())
                      if (private_helper(modules[p], n) and not (shadowed and n.decorator_list)
                          or standard and temporary_owner(modules[p], n))}
                  for p, nodes in reached.items() if p not in external}
    decorated = set()
    for tree in modules.values():
        for node in module_nodes(tree):
            if isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
                decorated.add(node.id)
            elif isinstance(node, ast.alias):
                decorated.add(node.asname or node.name)
            elif isinstance(node, ast.arg):
                decorated.add(node.arg)
            elif isinstance(node, (*functions, ast.ClassDef)):
                decorated.add(node.name)
    shadowed_archive = any(p.stem == "tarfile" or "tarfile" in p.parts for p in modules)
    for path, nodes in candidates.items():
        if shadowed_archive or not clean_module(modules[path], "tarfile"):
            continue
        attrs = {n.value for n in module_nodes(modules[path]) if isinstance(n, ast.Attribute)}
        if any(isinstance(n, ast.Name) and n.id == "tarfile" and n not in attrs for n in module_nodes(modules[path])):
            continue
        for fn in [item for item in nodes if isinstance(item, ast.FunctionDef)]:
            nodes.update(archive_streams(fn))
        for cls in reached[path] - exposed.get(path, set()):
            if isinstance(cls, ast.ClassDef) and cls.bases:
                methods = archive_reader(modules[path], cls)
                if methods and all(m.name not in escaped for m in methods):
                    nodes.update(methods)
    exception_reasons(modules, bindings, reached, candidates, isolated, roots)
    managed_calls(bindings, candidates, direct)
    called_members(bindings, candidates, direct, escaped, decorated)
    command_statuses(modules, candidates, roots, definitions, users, isolated)
    forwarded_state(modules, candidates, roots, bindings, escaped)
    command_receivers(modules, candidates, users, isolated, roots, escaped)
    if "property" not in decorated:
        for path, nodes in candidates.items():
            nodes.update(list(derived_fields(modules[path], nodes)))
    internal = {p: {n.lineno for n in nodes} for p, nodes in candidates.items()}
    runtime_hooks(modules, reached, internal, isolated, roots)
    inputs = {p: list(local_inputs(modules[p], internal[p], roots[p], users[p.stem], isolated))
              for p in internal if p in roots}
    return internal, inputs
