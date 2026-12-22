# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Identify sources consumed by temporary, non-publishable Cargo builds."""

import ast
from pathlib import PurePosixPath
import re

from protobuf_python_calls import function_body, rebound
from protobuf_python_commands import clean_module, dotted


def constant(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else ""


def relative(node, root):
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div) and dotted(node.left) == root:
        path = constant(node.right)
        if re.fullmatch(r"[\w.-]+(?:/[\w.-]+)*", path) and ".." not in path and str(PurePosixPath(path)) == path:
            return path
    return None


def assignment(node):
    if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
        return node.targets[0]


def repository_root(path, tree, modules, imported=False):
    for node in tree.body:
        target = assignment(node)
        if target and ast.unparse(node.value) == f"Path(__file__).resolve().parents[{len(path.parts) - 1}]":
            if not rebound(tree, target.id, original=target):
                yield target.id
        if not imported and isinstance(node, ast.ImportFrom) and node.module and not node.level:
            sibling = path.parent / (node.module + ".py")
            if sibling in modules:
                roots = set(repository_root(sibling, modules[sibling], modules, True))
                for item in node.names:
                    name = item.asname or item.name
                    if item.name in roots and not rebound(tree, name, original=item):
                        yield name


def private_manifest(call, directory):
    if not (isinstance(call.func, ast.Attribute) and call.func.attr == "write_text"
            and relative(call.func.value, directory) == "Cargo.toml" and len(call.args) == 1):
        return False
    prefix = call.args[0]
    while isinstance(prefix, ast.BinOp) and isinstance(prefix.op, ast.Add):
        prefix = prefix.left
    parts = prefix.values if isinstance(prefix, ast.JoinedStr) else [prefix]
    text = "".join(constant(part) or "?" for part in parts)
    package = text.split("\n[", 1)[0]
    return (package.startswith("[package]\n") and "?" not in package
            and re.search(r"^publish[ \t]*=[ \t]*false[ \t]*$", package, re.M)
            and "\n[workspace]\n" in text)


def temporary_packages(block):
    if len(block.items) != 1:
        return
    context = block.items[0]
    call = context.context_expr
    if not (isinstance(call, ast.Call) and dotted(call.func) == "tempfile.TemporaryDirectory"
            and isinstance(context.optional_vars, ast.Name) and not call.args
            and not rebound(block, context.optional_vars.id, original=context.optional_vars)
            and all(k.arg == "prefix" and re.fullmatch(r"[\w-]+", constant(k.value)) for k in call.keywords)):
        return
    directories = set()
    for statement in block.body:
        target = assignment(statement)
        if not target or rebound(block, target.id, original=target):
            continue
        value = statement.value
        if ast.unparse(value) == "Path(" + context.optional_vars.id + ")" or any(relative(value, d) for d in directories):
            directories.add(target.id)
    for directory in directories:
        for statement in block.body:
            if isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call) and private_manifest(statement.value, directory):
                yield directory, statement.lineno


def cargo_command(command, cwd=None):
    if not isinstance(command, ast.List) or len(command.elts) < 2 or constant(command.elts[0]) != "cargo":
        return False
    args = command.elts[1:]
    if isinstance(args[0], ast.JoinedStr) and constant(args[0].values[0]) == "+":
        args = args[1:]
    if not args or any(isinstance(arg, ast.Starred) for arg in args):
        return False
    action = args[0]
    if not (constant(action) == "build" or isinstance(action, ast.IfExp)
            and constant(action.body) == "rustc" and constant(action.orelse) == "check"):
        return False
    if "--offline" not in {constant(arg) for arg in args}:
        return False
    for i, arg in enumerate(args):
        flag = constant(arg)
        if flag.startswith("--manifest-path"):
            if flag != "--manifest-path" or not cwd or i + 1 == len(args):
                return False
            manifest = args[i + 1]
            if not (isinstance(manifest, ast.Call) and dotted(manifest.func) == "str"
                    and len(manifest.args) == 1 and relative(manifest.args[0], cwd) == "Cargo.toml"):
                return False
    return True


def builds(call, directory, functions):
    runner = functions.get(dotted(call.func))
    if not runner or not runner.args.args:
        return False
    params = {arg.arg: arg for arg in runner.args.args}
    actual = dict(zip(params, call.args))
    for invoke in function_body(runner):
        if not isinstance(invoke, ast.Call) or dotted(invoke.func) != "subprocess.run" or not invoke.args:
            continue
        cwd = next((dotted(kw.value) for kw in invoke.keywords if kw.arg == "cwd"), None)
        if cwd not in actual or dotted(actual[cwd]) != directory or rebound(runner, cwd, original=params[cwd]):
            continue
        command = dotted(invoke.args[0])
        if command in actual:
            return not rebound(runner, command, original=params[command]) and cargo_command(actual[command])
        definitions = [stmt for stmt in runner.body if assignment(stmt) and assignment(stmt).id == command]
        return len(definitions) == 1 and definitions[0].lineno < invoke.lineno and cargo_command(definitions[0].value, cwd)
    return False


def fixture_read(node, roots):
    if not (assignment(node) and isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Attribute)
            and node.value.func.attr == "read_text" and not node.value.args and not node.value.keywords):
        return
    for root in roots:
        path = relative(node.value.func.value, root)
        if path and path.endswith(".rs"):
            return path


def fixture_sources(scope, directory, after, roots, functions):
    calls = [n for n in function_body(scope) if isinstance(n, ast.Call) and n.lineno > after]
    for node in scope.body:
        path = fixture_read(node, roots)
        if not path or node.lineno <= after:
            continue
        name = assignment(node).id
        reads = [n for n in ast.walk(scope) if isinstance(n, ast.Name) and n.id == name and isinstance(n.ctx, ast.Load)]
        writes = [n for n in ast.walk(scope) if isinstance(n, ast.Name) and n.id == name and not isinstance(n.ctx, ast.Load)]
        appends = {n.target for n in ast.walk(scope) if isinstance(n, ast.AugAssign)
                   and isinstance(n.op, ast.Add) and constant(n.value)}
        if len(reads) != 1 or set(writes) - {assignment(node)} - appends:
            continue
        for call in calls:
            if not (call.lineno > node.lineno and isinstance(call.func, ast.Attribute) and call.func.attr == "write_text"
                    and relative(call.func.value, directory) == "src/lib.rs" and len(call.args) == 1):
                continue
            content = call.args[0]
            if isinstance(content, ast.BinOp) and isinstance(content.op, ast.Add):
                content = content.right
            if content == reads[0] and any(c.lineno > call.lineno and builds(c, directory, functions)
                                           and not rebound(scope, dotted(c.func)) for c in calls):
                yield path


def probe_sources(path, modules, private):
    tree = modules[path]
    if any(p.stem in {"pathlib", "tempfile", "subprocess"} for p in modules):
        return []
    if not clean_module(tree, "tempfile") or not clean_module(tree, "subprocess"):
        return []
    imports = [a for n in tree.body if isinstance(n, ast.ImportFrom) and n.module == "pathlib" and not n.level
               for a in n.names if a.name == "Path" and not a.asname]
    if len(imports) != 1 or rebound(tree, "Path", original=imports[0]):
        return []
    roots = set(repository_root(path, tree, modules))
    if not roots:
        return []
    # Local variables in unrelated functions cannot replace a module
    # binding. Recheck the actual calling scope at each dispatch below.
    top = ast.Module(body=[n for n in tree.body if not isinstance(n, ast.FunctionDef)], type_ignores=[])
    functions = {f.name: f for f in tree.body if isinstance(f, ast.FunctionDef) and f.lineno in private
                 and not f.decorator_list and not rebound(top, f.name)}
    found = set()
    for function in functions.values():
        for block in function.body:
            if not isinstance(block, ast.With):
                continue
            for directory, after in temporary_packages(block):
                found.update(fixture_sources(block, directory, after, roots, functions))
                # A helper may populate an additional inspection build in
                # the same workspace. Require a single direct call site.
                for call in function_body(block):
                    if not isinstance(call, ast.Call) or call.lineno <= after:
                        continue
                    helper = functions.get(dotted(call.func))
                    if not helper or rebound(function, helper.name) or sum(isinstance(n, ast.Name) and n.id == helper.name for n in ast.walk(tree)) != 1:
                        continue
                    for arg, param in zip(call.args, helper.args.args):
                        if dotted(arg) == directory and not rebound(helper, param.arg, original=param):
                            found.update(fixture_sources(helper, param.arg, 0, roots, functions))
    return sorted(found)
