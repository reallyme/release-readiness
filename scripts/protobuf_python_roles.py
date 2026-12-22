# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Identify Python test cases and process entry points from the parsed module."""

import ast
import re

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


def test_class(node, isolated):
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
    if not tests or not any(assertion(n) for n in ast.walk(node)):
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
        if any(d is not None and not isinstance(d, (ast.Constant, ast.Name)) for d in defaults):
            return False
        if m in tests and returns_value(m):
            return False
    return True


def test_cases(tree, path, isolated):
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
        elif found and isinstance(node, ast.ClassDef) and test_class(node, isolated):
            tests.add(node)
    return tests


def exit_call(guard):
    # An error handler may translate local failures to another exit status.
    # The successful path must terminate the process with the result of main.
    if len(guard.body) != 1:
        return None
    statement = guard.body[0]
    if isinstance(statement, ast.Try):
        if len(statement.body) != 1 or statement.orelse or statement.finalbody:
            return None
        statement = statement.body[0]
    if isinstance(statement, ast.Raise) and not statement.cause:
        call = statement.exc
        if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name) or call.func.id != "SystemExit":
            return None
    elif isinstance(statement, ast.Expr):
        call = statement.value
        if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and call.func.attr == "exit"
                and isinstance(call.func.value, ast.Name) and call.func.value.id == "sys"):
            return None
    else:
        return None
    if call.keywords or len(call.args) != 1 or not isinstance(call.args[0], ast.Call):
        return None
    result = call.args[0]
    if not result.args and not result.keywords and isinstance(result.func, ast.Name) and result.func.id == "main":
        return call
    return None


def status_tail(node):
    if isinstance(node, ast.Return):
        return True
    return (isinstance(node, ast.Try) and node.handlers and not node.orelse and not node.finalbody
            and isinstance(node.body[-1], ast.Return)
            and all(isinstance(handler.body[-1], ast.Return) for handler in node.handlers))


def bound_pattern(node):
    # Structural pattern matching first appeared in Python 3.10.
    if isinstance(node, ast.ExceptHandler) or type(node).__name__ in {"MatchAs", "MatchStar"}:
        return node.name
    if type(node).__name__ == "MatchMapping":
        return node.rest
    return None


def command_entry(node, roots, tree, invoked=False):
    # A fixed integer returned solely to the OS is not a data API. Never
    # extend this evidence to other functions, models, or serialization.
    if node.name != "main" or len(roots) != 1:
        return False
    if not (invoked and node.returns is None) and not (isinstance(node.returns, ast.Name) and node.returns.id == "int"):
        return False
    if list(ast.iter_child_nodes(node.args)) or getattr(node, "type_params", ()) or not status_tail(node.body[-1]):
        return False
    call = exit_call(next(iter(roots)))
    if not call:
        return False
    protected = {"__name__", "SystemExit", "main", "int", "sys"}
    imports = {alias for statement in tree.body if isinstance(statement, ast.Import)
               for alias in statement.names if alias.name == "sys" and not alias.asname}
    for item in ast.walk(tree):
        if isinstance(item, ast.Name) and item.id in protected:
            if not isinstance(item.ctx, ast.Load) or item.id == "main" and item is not call.args[0].func:
                return False
        if isinstance(item, ast.alias) and (item.asname or item.name.split(".")[0]) in protected:
            if item not in imports:
                return False
        if isinstance(item, (ast.ClassDef, *functions)) and item is not node and item.name in protected:
            return False
        if bound_pattern(item) in protected:
            return False
        if isinstance(item, ast.Attribute) and isinstance(item.ctx, (ast.Store, ast.Del)) and item.attr == "exit":
            return False
    if isinstance(call.func, ast.Attribute) and len(imports) != 1:
        return False
    statuses = [n.value for n in ast.walk(node) if isinstance(n, ast.Return)]
    return (bool(statuses) and all(isinstance(n, ast.Constant) and type(n.value) is int
                                   and 0 <= n.value <= 255 for n in statuses)
            and not any(isinstance(n, (ast.Yield, ast.YieldFrom)) for n in ast.walk(node)))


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
    if node.decorator_list:
        imports = [item for n in tree.body if isinstance(n, ast.ImportFrom)
                   and n.module == "dataclasses" and not n.level for item in n.names
                   if item.name == "dataclass" and not item.asname]
        if len(node.decorator_list) != 1 or len(imports) != 1 or any(
                (isinstance(n, ast.alias) and n not in imports and (n.asname or n.name) == "dataclass")
                or (isinstance(n, ast.Name) and n.id == "dataclass" and isinstance(n.ctx, ast.Store))
                or (isinstance(n, (*functions, ast.ClassDef)) and n.name == "dataclass") for n in ast.walk(tree)):
            return False
        decorator = node.decorator_list[0]
        if not (isinstance(decorator, ast.Call) and isinstance(decorator.func, ast.Name)
                and decorator.func.id == "dataclass" and not decorator.args
                and len(decorator.keywords) == 1 and decorator.keywords[0].arg == "frozen"
                and isinstance(decorator.keywords[0].value, ast.Constant)
                and decorator.keywords[0].value.value is True):
            return False
    return any(isinstance(n, (ast.FunctionDef, ast.AnnAssign)) for n in node.body)


def suite_helpers(path, cases, users, defs):
    """A test imported from another module can expose its dependencies."""
    if not cases or users[path.stem] - {path}:
        return False
    helpers = {n for n in defs.values() if isinstance(n, (ast.ClassDef, *functions))} - cases
    calls = {n.func.id for case in cases for n in ast.walk(case) if isinstance(n, ast.Call)
             and isinstance(n.func, ast.Name)}
    return all(isinstance(n, ast.FunctionDef) and not n.decorator_list and n.name in calls for n in helpers)


def command_bindings(modules, definitions, exposes):
    files, bindings = {}, {}
    for path in modules:
        files[path.stem] = None if path.stem in files else path
    for path, tree in modules.items():
        if (not files[path.stem] or exposes(tree) or any(p / "__init__.py" in modules for p in path.parents)
                or any(part.lower() in {"adapter", "adapters", "facade", "facades", "wrapper", "wrappers"}
                       for part in path.parts)):
            continue
        # Only unambiguous same-directory imports can confer tool ownership.
        # Ambiguous, dynamic and package imports still count as consumers.
        bound = {key: (path, node) for key, node in definitions(tree).items() if node}
        for node in ast.walk(tree):
            if not isinstance(node, ast.ImportFrom) or node.level or not node.module:
                continue
            target = files.get(node.module)
            if target is None or target.parent != path.parent:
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
            edge = bindings[path].get(node)
            if edge:
                pending.append(edge)
            continue
        reached.setdefault(path, set()).add(node)
        local = local_bindings(node)
        for use in ast.walk(node):
            if isinstance(use, ast.Name) and use.id not in local and isinstance(use.ctx, ast.Load):
                edge = bindings[path].get(use.id)
                if edge:
                    pending.append(edge)
    return reached


def binding(bindings, path, name):
    target = bindings[path].get(name)
    if target and isinstance(target[1], str):
        target = bindings.get(target[0], {}).get(target[1])
    return target


def method_calls(owner, direct):
    # Start with methods called on an actual constructor result and follow
    # direct self calls. An unrelated object's method name proves nothing.
    methods = {n.name: n for n in owner.body if isinstance(n, ast.FunctionDef)}
    if len(methods) != sum(isinstance(n, ast.FunctionDef) for n in owner.body):
        return
    pending, seen = list(direct), set()
    while pending:
        name = pending.pop()
        method = methods.get(name)
        if not method or method in seen or method.decorator_list or getattr(method, "type_params", ()):
            continue
        args = method.args.posonlyargs + method.args.args
        if not args or args[0].arg != "self":
            continue
        seen.add(method)
        yield method
        for call in ast.walk(method):
            if (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                    and isinstance(call.func.value, ast.Name) and call.func.value.id == "self"):
                pending.append(call.func.attr)


def pool_callbacks(tree):
    # A standard executor consumed inside its own context manager cannot
    # register the callback on an application object. Reject other executors,
    # arbitrary receivers and rebinding of either the import or the instance.
    imports = [a for n in tree.body if isinstance(n, ast.ImportFrom)
               and n.module == "concurrent.futures" and not n.level for a in n.names
               if a.name == "ThreadPoolExecutor" and not a.asname]
    if len(imports) != 1:
        return set()
    reserved = {"ThreadPoolExecutor", "list"}
    callbacks, references = set(), set()
    for block in ast.walk(tree):
        if not isinstance(block, ast.With) or len(block.items) != 1 or len(block.body) != 1:
            continue
        item = block.items[0]
        manager, handle = item.context_expr, item.optional_vars
        if not (isinstance(manager, ast.Call) and isinstance(manager.func, ast.Name)
                and manager.func.id == "ThreadPoolExecutor" and isinstance(handle, ast.Name)):
            continue
        statement = block.body[0]
        if not isinstance(statement, ast.Assign) or not isinstance(statement.value, ast.Call):
            continue
        consume = statement.value
        if not (isinstance(consume.func, ast.Name) and consume.func.id == "list"
                and len(consume.args) == 1 and not consume.keywords):
            continue
        call = consume.args[0]
        if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                and isinstance(call.func.value, ast.Name) and call.func.value.id == handle.id
                and call.func.attr == "map" and len(call.args) >= 2):
            continue
        if handle.id in reserved:
            return set()
        reserved.add(handle.id)
        references.update((manager.func, handle, call.func.value))
        callbacks.add(call.args[0])
    if not callbacks:
        return set()
    for n in ast.walk(tree):
        if isinstance(n, ast.alias) and n not in imports and (n.asname or n.name.split(".")[0]) in reserved:
            return set()
        if (isinstance(n, (*functions, ast.ClassDef)) and n.name in reserved) or bound_pattern(n) in reserved:
            return set()
        if isinstance(n, ast.arg) and n.arg in reserved:
            return set()
        if isinstance(n, ast.Name) and n.id in reserved and n not in references:
            if n.id != "list" or not isinstance(n.ctx, ast.Load):
                return set()
    return callbacks


def local_bindings(node):
    if not isinstance(node, functions):
        return set()
    # Default arguments are evaluated before local variables exist.
    locals_ = {n.arg for n in ast.iter_child_nodes(node.args) if isinstance(n, ast.arg)}
    locals_.update(n.targets[0].id for n in node.body if isinstance(n, ast.Assign)
                   and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name))
    outer = {name for n in ast.walk(node) if isinstance(n, (ast.Global, ast.Nonlocal)) for name in n.names}
    outer.update(n.id for n in ast.walk(node.args) if isinstance(n, ast.Name))
    return locals_ - outer


def command_uses(bindings, reached, exposed, modules):
    direct, escaped = {}, set()
    shadowed = any(p.stem == "concurrent" or "concurrent" in p.parts for p in modules)
    for path, nodes in reached.items():
        callbacks = set() if shadowed else pool_callbacks(modules[path])
        for node in nodes:
            local = local_bindings(node)
            callees = {n.func for n in ast.walk(node) if isinstance(n, ast.Call)} | callbacks
            for use in ast.walk(node):
                if isinstance(use, ast.Attribute):
                    if use not in callees:
                        escaped.add(use.attr)
                    elif isinstance(use.value, ast.Call) and isinstance(use.value.func, ast.Name):
                        target = binding(bindings, path, use.value.func.id)
                        if target and isinstance(target[1], ast.ClassDef):
                            direct.setdefault(target[1], set()).add(use.attr)
                if isinstance(use, ast.Name) and use not in callees and use.id not in local and isinstance(use.ctx, ast.Load):
                    target = binding(bindings, path, use.id)
                    if target and isinstance(target[1], functions):
                        exposed.setdefault(target[0], set()).add(target[1])
    return direct, escaped


def command_scope(modules, roots, users, tests, definitions, exposes):
    if not roots or users["*"]:
        return {}
    bindings = command_bindings(modules, definitions, exposes)
    reached = tool_references(bindings, ((path, n) for path in roots for n in roots[path] if isinstance(n, ast.If)))
    isolated = {p for p in bindings if suite_helpers(p, tests[p], users, definitions(modules[p]))}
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
    unrelated = ((p, n) for p in reached for n in modules[p].body if n not in reached[p])
    exposed = tool_references(bindings, unrelated)
    direct, escaped = command_uses(bindings, reached, exposed, modules)
    shadowed = any(path.name == "dataclasses.py" for path in modules)
    candidates = {p: {n for n in nodes - exposed.get(p, set())
                      if private_helper(modules[p], n) and not (shadowed and n.decorator_list)}
                  for p, nodes in reached.items() if p not in external}
    for nodes in candidates.values():
        members = {m for n in nodes if isinstance(n, ast.ClassDef) and not n.bases
                   for m in method_calls(n, direct.get(n, ())) if m.name not in escaped}
        nodes.update(members)
    return {p: [n.lineno for n in nodes] for p, nodes in candidates.items()}
