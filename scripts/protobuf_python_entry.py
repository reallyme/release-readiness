# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Trace process entry points and their status returns without executing a command."""

import ast

from protobuf_python_calls import bound_pattern, function_body, functions, module_nodes, rebound
from protobuf_python_commands import clean_module, dotted, statement_is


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


def entry_bindings(node, tree, invocation, uses_sys):
    protected = {"__name__", "SystemExit", "main", "int", "sys"}
    imports = {alias for statement in tree.body if isinstance(statement, ast.Import)
               for alias in statement.names if alias.name == "sys" and not alias.asname}
    for item in module_nodes(tree):
        if isinstance(item, ast.Name) and item.id in protected:
            if not isinstance(item.ctx, ast.Load) or item.id == "main" and item is not invocation:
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
    if uses_sys and len(imports) != 1:
        return False
    return True


def subprocess_status(node, value):
    if not isinstance(value, ast.Attribute) or value.attr != "returncode":
        return False
    result = value.value
    if isinstance(result, ast.Name):
        stores = [n for n in ast.walk(node) if isinstance(n, ast.Name) and n.id == result.id
                  and not isinstance(n.ctx, ast.Load)]
        if len(stores) != 1:
            return False
        assignments = [n for n in ast.walk(node) if isinstance(n, ast.Assign) and n.targets == stores]
        if not assignments or assignments[0].lineno >= result.lineno:
            return False
        result = assignments[0].value
    return isinstance(result, ast.Call) and dotted(result.func) == "subprocess.run"


def imported_once(tree, module, name):
    bindings = [alias for node in tree.body if isinstance(node, ast.ImportFrom)
                and node.module == module and not node.level
                for alias in node.names if alias.name == name and not alias.asname]
    return len(bindings) == 1 and not rebound(tree, name, original=bindings[0])


def exit_stack(tree, statement):
    # ExitStack changes resource lifetime, not the explicit exit values.
    # A user-defined context manager is not evidence of this CLI pattern.
    if not isinstance(statement, ast.With) or len(statement.items) != 1:
        return False
    context = statement.items[0].context_expr
    return (isinstance(context, ast.Call) and dotted(context.func) == "ExitStack"
            and not context.args and not context.keywords and imported_once(tree, "contextlib", "ExitStack"))


def delegated_status(tree, value, stack):
    # A CLI may delegate to one local driver. An annotation alone cannot
    # prove that the returned value is an exit code rather than a payload.
    if not isinstance(value, ast.Call) or not isinstance(value.func, ast.Name):
        return False
    driver = next((n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == value.func.id), None)
    if (not driver or driver.decorator_list or rebound(tree, driver.name, original=driver)
            or not isinstance(driver.returns, ast.Name) or driver.returns.id != "int"):
        return False
    tail = driver.body[-1]
    if isinstance(tail, ast.Try) and tail.finalbody and not tail.handlers and not tail.orelse:
        tail = tail.body[-1]
    if stack and exit_stack(tree, tail):
        tail = tail.body[-1]
    if not status_tail(tail):
        return False
    for node in function_body(driver):
        if isinstance(node, (ast.Yield, ast.YieldFrom)):
            return False
        if isinstance(node, ast.Return) and not literal_status(node.value):
            return False
    return True


def literal_status(value):
    return isinstance(value, ast.Constant) and type(value.value) is int and 0 <= value.value <= 255


def command_entry(node, roots, tree, invoked=False, process=False, stack=False):
    if node.name != "main" or len(roots) != 1:
        return False
    if list(ast.iter_child_nodes(node.args)) or getattr(node, "type_params", ()):
        return False
    guard = next(iter(roots))
    if any(isinstance(n, (ast.Yield, ast.YieldFrom)) for n in ast.walk(node)):
        return False
    statuses = [n.value for n in function_body(node) if isinstance(n, ast.Return)]
    call = exit_call(guard)
    if not call:
        if not process or any(v is not None for v in statuses) or len(guard.body) != 1:
            return False
        if node.returns is not None and not (isinstance(node.returns, ast.Constant) and node.returns.value is None):
            return False
        statement = guard.body[0]
        if isinstance(statement, ast.Try) and len(statement.body) == 1 and not statement.orelse and not statement.finalbody:
            statement = statement.body[0]
        return (isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call)
                and dotted(statement.value.func) == "main" and not statement.value.args and not statement.value.keywords
                and entry_bindings(node, tree, statement.value.func, False))
    if not (invoked and node.returns is None) and not (isinstance(node.returns, ast.Name) and node.returns.id == "int"):
        return False
    if not status_tail(node.body[-1]) or not entry_bindings(node, tree, call.args[0].func, isinstance(call.func, ast.Attribute)):
        return False
    child = process and clean_module(tree, "subprocess")
    return bool(statuses) and all(
        literal_status(n) or child and subprocess_status(node, n)
        or invoked and delegated_status(tree, n, stack) for n in statuses)


def replaces_files(tree, calls):
    targets = {n.func.id for n in calls if isinstance(n.func, ast.Name) and not n.args and not n.keywords}
    for fn in tree.body:
        if (not isinstance(fn, ast.FunctionDef) or fn.name not in targets or fn.decorator_list
                or list(ast.iter_child_nodes(fn.args)) or rebound(tree, fn.name, original=fn)):
            continue
        body = tuple(function_body(fn))
        if any(isinstance(n, (ast.Yield, ast.YieldFrom)) for n in body):
            continue
        if any(isinstance(n, ast.Call) and dotted(n.func) == "os.replace" for n in body):
            return True
    return False


def process_entry(tree, node, shadowed):
    # A script can be launched by a release wrapper, a hook or a developer.
    # Establish an actual OS interaction in the guarded function. A path,
    # shebang or a function named main supplies no evidence by itself.
    def available(module):
        return module not in shadowed and clean_module(tree, module)

    calls = [n for n in function_body(node) if isinstance(n, ast.Call)]
    operations = {dotted(n.func) for n in calls}
    if operations & {"subprocess.run", "subprocess.check_output"} and available("subprocess"):
        return True
    if "os.environ.get" in operations and available("os"):
        return True
    if available("sys") and any(dotted(n.func) == "print" and any(
            k.arg == "file" and dotted(k.value) == "sys.stderr" for k in n.keywords) for n in calls):
        if any(isinstance(n.func, ast.Attribute) and n.func.attr == "read_text" for n in calls):
            return True
        # An installer can delegate the filesystem transaction to a
        # single private driver and reserve main for exit handling.
        if available("os") and replaces_files(tree, calls):
            return True
    if "argparse.ArgumentParser" not in operations or not available("argparse"):
        return False
    parsers = {n.targets[0].id for n in node.body if isinstance(n, ast.Assign) and len(n.targets) == 1
               and isinstance(n.targets[0], ast.Name) and isinstance(n.value, ast.Call)
               and dotted(n.value.func) == "argparse.ArgumentParser"}
    for call in calls:
        if call.args or call.keywords or not isinstance(call.func, ast.Attribute) or call.func.attr != "parse_args":
            continue
        receiver = call.func.value
        if isinstance(receiver, ast.Call) and dotted(receiver.func) == "argparse.ArgumentParser":
            return True
        if isinstance(receiver, ast.Name) and receiver.id in parsers and sum(
                isinstance(n, ast.Name) and n.id == receiver.id and not isinstance(n.ctx, ast.Load)
                for n in ast.walk(node)) == 1:
            return True
    return False


def argv_entry(tree, guard, definitions):
    if len(guard.body) != 1 or not isinstance(guard.body[0], ast.Expr) or not clean_module(tree, "sys"):
        return False
    call = guard.body[0].value
    if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name) or len(call.args) != 1 or call.keywords:
        return False
    target = definitions.get(call.func.id)
    if not (isinstance(target, ast.FunctionDef) and not target.decorator_list
            and isinstance(target.returns, ast.Constant) and target.returns.value is None
            and not any(isinstance(n, (ast.Return, ast.Yield, ast.YieldFrom)) for n in ast.walk(target))):
        return False
    argument = call.args[0]
    if isinstance(argument, ast.Call) and dotted(argument.func) == "Path" and len(argument.args) == 1 and not argument.keywords:
        argument = argument.args[0]
    return isinstance(argument, ast.Subscript) and dotted(argument.value) == "sys.argv"


def fixture_root(value):
    # Match a literal subdirectory of this test suite's fixtures. Neither a
    # directory named tests nor a write_bytes method proves an entry point.
    parts = []
    while isinstance(value, ast.BinOp) and isinstance(value.op, ast.Div):
        name = value.right
        if not (isinstance(name, ast.Constant) and isinstance(name.value, str) and name.value.isidentifier()):
            return False
        parts.append(name.value)
        value = value.left
    expected = ast.parse("Path(__file__).resolve().parents[1]", mode="eval").body
    return (bool(parts) and parts[-1] == "fixtures" and isinstance(value, ast.Subscript)
            and ast.dump(value) == ast.dump(expected))


def fixture_name(value):
    # Interpolations may name local axes of a test matrix. Calls and
    # path expressions are not evidence of a suite-local output.
    parts = value.values if isinstance(value, ast.JoinedStr) else [value]
    for part in parts:
        if isinstance(part, ast.FormattedValue) and isinstance(part.value, ast.Name) and not part.format_spec:
            continue
        if not isinstance(part, ast.Constant) or not isinstance(part.value, str):
            return False
        if any(separator in part.value for separator in ("/", '\\', "..")):
            return False
    if not parts or not isinstance(parts[-1], ast.Constant):
        return False
    _, dot, suffix = parts[-1].value.rpartition(".")
    return bool(dot) and suffix.isalnum()


def writes_fixtures(path, tree, main, shadowed):
    if (path.parent.parts[-2:] != ("tests", "support") or "pathlib" in shadowed
            or not imported_once(tree, "pathlib", "Path") or rebound(tree, "__file__")):
        return False
    for node in main.body:
        if not (isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name)
                and fixture_root(node.value)):
            continue
        target = node.targets[0]
        if rebound(main, target.id, original=target):
            continue
        for call in function_body(main):
            if not isinstance(call, ast.Call) or call.lineno <= node.lineno or len(call.args) != 1 or call.keywords:
                continue
            if not isinstance(call.func, ast.Attribute) or call.func.attr != "write_bytes":
                continue
            file = call.func.value
            if (isinstance(file, ast.BinOp) and isinstance(file.op, ast.Div)
                    and dotted(file.left) == target.id and fixture_name(file.right)):
                return True
    return False


def parsed_argument(node, name):
    return (isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name)
            and node.value.id == name and not node.attr.startswith("_"))


def fixture_cli(path, tree, guard, defs, shadowed):
    # Only a direct parser-to-command invocation under the entry guard can
    # seed this graph. All imported helpers remain subject to exposure checks.
    if (path.parent.name != "tests" or "argparse" in shadowed or not clean_module(tree, "argparse")
            or len(guard.body) < 4 or not isinstance(guard.body[-1], ast.Expr)):
        return False
    start, args = guard.body[0], guard.body[-2]
    for assignment in (start, args):
        if not (isinstance(assignment, ast.Assign) and len(assignment.targets) == 1 and
                isinstance(assignment.targets[0], ast.Name) and isinstance(assignment.value, ast.Call)):
            return False
        target = assignment.targets[0]
        if rebound(tree, target.id, original=target):
            return False
    parser, values = start.targets[0].id, args.targets[0].id
    if (dotted(start.value.func) != "argparse.ArgumentParser" or args.value.args or args.value.keywords or
            dotted(args.value.func) != parser + ".parse_args"):
        return False
    for item in guard.body[1:-2]:
        if not (isinstance(item, ast.Expr) and isinstance(item.value, ast.Call)
                and dotted(item.value.func) == parser + ".add_argument"):
            return False
    call = guard.body[-1].value
    if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name) or not call.args:
        return False
    driver = defs.get(call.func.id)
    return (isinstance(driver, ast.FunctionDef) and not driver.decorator_list and
            not rebound(tree, driver.name, original=driver) and
            (driver.returns is None or isinstance(driver.returns, ast.Constant) and driver.returns.value is None) and
            not any(isinstance(n, (ast.Return, ast.Yield, ast.YieldFrom)) for n in function_body(driver))
            and all(parsed_argument(arg, values) for arg in call.args)
            and all(arg.arg and parsed_argument(arg.value, values) for arg in call.keywords))


def unpacked_maps(tree):
    # Unpacking immediately consumes the built-in iterator. Returning it,
    # aliasing it, or calling a different map would let the callback escape.
    if rebound(tree, "map", member="__call__"):
        return set()
    callbacks = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Assign) or len(node.targets) != 1 or not isinstance(node.targets[0], ast.Tuple):
            continue
        targets = node.targets[0].elts
        if len(targets) < 2 or not all(isinstance(t, ast.Name) for t in targets):
            continue
        call = node.value
        if not (isinstance(call, ast.Call) and dotted(call.func) == "map"
                and not call.keywords and len(call.args) == 2):
            continue
        function, items = call.args
        if (isinstance(function, ast.Name) and isinstance(items, ast.Subscript)
                and isinstance(items.value, ast.Name) and isinstance(items.slice, ast.Slice)):
            callbacks.add(function)
    return callbacks


def temporary_owner(tree, fn):
    # A single yield of the acquired temporary path is resource management.
    # Other decorators and generators may define exported interfaces.
    if (not isinstance(fn, ast.FunctionDef) or getattr(fn, "type_params", ())
            or len(fn.decorator_list) != 1 or dotted(fn.decorator_list[0]) != "contextmanager"
            or not imported_once(tree, "contextlib", "contextmanager")
            or not imported_once(tree, "pathlib", "Path") or not clean_module(tree, "tempfile")):
        return False
    body = fn.body[1:] if ast.get_docstring(fn) is not None else fn.body
    if len(body) != 1 or not isinstance(body[0], ast.With) or len(body[0].items) != 1:
        return False
    item = body[0].items[0]
    call, directory = item.context_expr, item.optional_vars
    if (not isinstance(call, ast.Call) or dotted(call.func) != "tempfile.TemporaryDirectory"
            or call.args or len(call.keywords) > 1 or not isinstance(directory, ast.Name)
            or rebound(fn, directory.id, original=directory)):
        return False
    if any(k.arg != "prefix" or not isinstance(k.value, ast.Constant)
           or not isinstance(k.value.value, str) for k in call.keywords):
        return False
    opening, closing = body[0].body[0], body[0].body[-1]
    if not (isinstance(opening, ast.Assign) and len(opening.targets) == 1
            and isinstance(opening.targets[0], ast.Name) and isinstance(opening.value, ast.Call)
            and dotted(opening.value.func) == "Path" and not opening.value.keywords
            and len(opening.value.args) == 1 and dotted(opening.value.args[0]) == directory.id):
        return False
    root = opening.targets[0]
    results = [n for n in function_body(fn) if isinstance(n, (ast.Return, ast.Yield, ast.YieldFrom))]
    return (isinstance(closing, ast.Expr) and isinstance(closing.value, ast.Yield)
            and results == [closing.value] and isinstance(closing.value.value, ast.Name)
            and closing.value.value.id == root.id and not rebound(fn, root.id, original=root))


def command_roots(modules, commands, entry, references, exposes_names):
    roots = {}
    shadowed = {p.stem for p in modules} | {part for p in modules for part in p.parent.parts}
    for path, tree in modules.items():
        guards = {n for n in tree.body if entry(n)}
        if len(guards) != 1 or exposes_names(tree):
            continue
        defs = references(tree)
        main = defs.get("main")
        invoked = str(path) in commands
        if main:
            if not isinstance(main, ast.FunctionDef) or main.decorator_list:
                continue
            process = process_entry(tree, main, shadowed) or writes_fixtures(path, tree, main, shadowed)
            if (invoked or process) and command_entry(main, guards, tree, invoked=True, process=process,
                                                      stack="contextlib" not in shadowed):
                roots[path] = guards
        elif "main" not in defs and not any(isinstance(n, ast.Name) and n.id in ("__name__", "SystemExit")
                                           and not isinstance(n.ctx, ast.Load) for n in module_nodes(tree)):
            guard = next(iter(guards))
            if invoked and any(isinstance(n, ast.Raise) and isinstance(n.exc, ast.Call)
                               and dotted(n.exc.func) == "SystemExit" and len(n.exc.args) == 1
                               and isinstance(n.exc.args[0], ast.Constant) and type(n.exc.args[0].value) is int
                               for n in ast.walk(guard)):
                roots[path] = guards
            elif fixture_cli(path, tree, guard, defs, shadowed):
                roots[path] = guards
            elif "sys" not in shadowed and argv_entry(tree, guard, defs):
                roots[path] = guards
    return roots


def parent_imports(tree):
    # A test runner may explicitly insert its parent directory before
    # importing the code under test. Do not infer a search path by basename.
    return any(isinstance(n, ast.Expr) and isinstance(n.value, ast.Call) and
               ast.unparse(n.value) == "sys.path.insert(0, str(Path(__file__).resolve().parents[1]))"
               for n in tree.body)


def namespace_target(module, path, roots, files, directories):
    parts = module.split(".")
    target = files.get(parts[-1])
    if not target:
        return None
    if len(parts) == 1:
        return target if target.parent in directories else None
    # Resolve complete imports relative to an actual entry point. A
    # same-named file in another subtree cannot supply the binding.
    if any(part in files for part in parts[:-1]):
        return None
    for directory in roots:
        if directory in path.parents and directory.joinpath(*parts).with_suffix(".py") == target:
            return target
    return None


def scratch_stems(tree, guard):
    # Trace just the name inventory under a temporary directory. Any
    # use of those names for dynamic imports still vetoes private roles.
    if len(guard.items) != 1:
        return
    item = guard.items[0]
    directory, call = item.optional_vars, item.context_expr
    if (not isinstance(directory, ast.Name) or directory.id != "temporary"
            or not isinstance(call, ast.Call) or dotted(call.func) != "tempfile.TemporaryDirectory"
            or call.args or len(call.keywords) > 1
            or any(k.arg != "prefix" or not isinstance(k.value, ast.Constant)
                   or not isinstance(k.value.value, str) for k in call.keywords)
            or rebound(tree, "temporary", original=directory)):
        return
    pending = ['directory = Path(temporary)', 'source = directory / "source"']
    for stmt in guard.body:
        if not isinstance(stmt, ast.Assign):
            continue
        if pending and statement_is(stmt, pending[0]):
            if rebound(tree, stmt.targets[0].id, original=stmt.targets[0]):
                return
            pending.pop(0)
        elif not pending and statement_is(stmt, 'module_names = {p.stem for p in (source / "scripts").glob("*.py")}'):
            yield stmt.value.generators[0].iter.args[0]


def inventory_patterns(tree, modules):
    # Exclude only the two observed inventory arguments from the import
    # index. Any other "*.py" occurrence must still block private roles.
    nodes = module_nodes(tree)
    if not any(isinstance(n, ast.Constant) and n.value in ("*.py", "scripts/*.py") for n in nodes):
        return set()
    if any({"subprocess", "pathlib", "tempfile"}.intersection((*p.parent.parts, p.stem)) for p in modules):
        return set()
    # Resolving the temporary directory requires whole-module binding
    # checks. Avoid repeating those scans for ambiguous directory owners.
    guards = [n for n in nodes if isinstance(n, ast.With) and any(
        isinstance(item.context_expr, ast.Call) and dotted(item.context_expr.func) == "tempfile.TemporaryDirectory"
        for item in n.items)]
    paths = set()
    scratch = clean_module(tree, "tempfile") and imported_once(tree, "pathlib", "Path")
    git = clean_module(tree, "subprocess")
    if scratch and len(guards) == 1:
        paths.update(scratch_stems(tree, guards[0]))
    for node in nodes:
        if (git and isinstance(node, ast.Call) and dotted(node.func) == "subprocess.run"
                and len(node.args) == 1 and isinstance(node.args[0], ast.List)
                and all(isinstance(a, ast.Constant) for a in node.args[0].elts)
                and [a.value for a in node.args[0].elts] == [
                    "git", "ls-files", "-z", "--cached", "--others", "--exclude-standard",
                    "--", "*.rs", "*.proto", "scripts/*.py"]
                and all(k.arg in {"cwd", "stdout", "stderr", "timeout", "check"} for k in node.keywords)):
            paths.add(node.args[0].elts[-1])
    return paths
