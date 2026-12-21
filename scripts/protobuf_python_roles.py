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


def command_entry(node, roots, tree):
    # A fixed integer returned solely to the OS is not a data API. Never
    # extend this evidence to other functions, models, or serialization.
    if node.name != "main" or len(roots) != 1 or not isinstance(node.returns, ast.Name) or node.returns.id != "int":
        return False
    if list(ast.iter_child_nodes(node.args)) or getattr(node, "type_params", ()) or not isinstance(node.body[-1], ast.Return):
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
        if isinstance(item, (ast.ExceptHandler, ast.MatchAs, ast.MatchStar)) and item.name in protected:
            return False
        if isinstance(item, ast.MatchMapping) and item.rest in protected:
            return False
        if isinstance(item, ast.Attribute) and isinstance(item.ctx, (ast.Store, ast.Del)) and item.attr == "exit":
            return False
    if isinstance(call.func, ast.Attribute) and len(imports) != 1:
        return False
    statuses = [n.value for n in ast.walk(node) if isinstance(n, ast.Return)]
    return (bool(statuses) and all(isinstance(n, ast.Constant) and type(n.value) is int
                                   and 0 <= n.value <= 255 for n in statuses)
            and not any(isinstance(n, (ast.Yield, ast.YieldFrom)) for n in ast.walk(node)))
