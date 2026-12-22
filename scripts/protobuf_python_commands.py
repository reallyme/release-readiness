# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Identify process entry points without importing repository modules."""

import ast

from protobuf_python_calls import bound_pattern, function_body, functions, module_nodes


def dotted(node):
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    return ".".join([node.id, *reversed(parts)]) if isinstance(node, ast.Name) else ""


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


def clean_module(tree, name):
    imports = [a for n in tree.body if isinstance(n, ast.Import) for a in n.names
               if a.name == name and not a.asname]
    return len(imports) == 1 and not any(
        isinstance(n, ast.Name) and n.id == name and not isinstance(n.ctx, ast.Load)
        or isinstance(n, ast.alias) and n not in imports and (n.asname or n.name.split(".")[0]) == name
        or isinstance(n, ast.arg) and n.arg == name or bound_pattern(n) == name
        or isinstance(n, (*functions, ast.ClassDef)) and n.name == name
        or isinstance(n, ast.Attribute) and not isinstance(n.ctx, ast.Load)
        and isinstance(n.value, ast.Name) and n.value.id == name for n in module_nodes(tree))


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


def command_entry(node, roots, tree, invoked=False, process=False):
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
        if not process or statuses or len(guard.body) != 1 or node.returns is not None:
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
        isinstance(n, ast.Constant) and type(n.value) is int and 0 <= n.value <= 255
        or child and subprocess_status(node, n) for n in statuses)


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


def command_roots(modules, commands, entry, references, exposes_names):
    roots = {}
    shadowed = {p.stem for p in modules}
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
            process = process_entry(tree, main, shadowed)
            if (invoked or process) and command_entry(main, guards, tree, invoked=True, process=process):
                roots[path] = guards
        elif "main" not in defs and not any(isinstance(n, ast.Name) and n.id in ("__name__", "SystemExit")
                                           and not isinstance(n.ctx, ast.Load) for n in module_nodes(tree)):
            guard = next(iter(guards))
            if invoked and any(isinstance(n, ast.Raise) and isinstance(n.exc, ast.Call)
                               and dotted(n.exc.func) == "SystemExit" and len(n.exc.args) == 1
                               and isinstance(n.exc.args[0], ast.Constant) and type(n.exc.args[0].value) is int
                               for n in ast.walk(guard)):
                roots[path] = guards
            elif "sys" not in shadowed and argv_entry(tree, guard, defs):
                roots[path] = guards
    return roots


def stderr_paths(tree, modules):
    # Quoting a filesystem path prevents control characters from reaching
    # the terminal. The result must go to stderr once, then the process exits.
    names = {"os", "sys", "json"}
    if any(p.stem in names or set(p.parts) & names for p in modules):
        return
    if not all(clean_module(tree, module) for module in names):
        return
    if any(isinstance(n, ast.Attribute) and not isinstance(n.ctx, ast.Load)
           and dotted(n).startswith("sys.stderr") for n in module_nodes(tree)):
        return
    for handler in module_nodes(tree):
        if not isinstance(handler, ast.ExceptHandler) or not handler.name or len(handler.body) != 3:
            continue
        assign, report, stop = handler.body
        if not (isinstance(assign, ast.Assign) and len(assign.targets) == 1 and isinstance(assign.targets[0], ast.Name)
                and isinstance(report, ast.Expr) and isinstance(report.value, ast.Call)
                and dotted(report.value.func) == "sys.stderr.write" and len(report.value.args) == 1
                and not report.value.keywords and isinstance(stop, ast.Expr) and isinstance(stop.value, ast.Call)
                and dotted(stop.value.func) == "sys.exit"):
            continue
        conditional = assign.value
        name = assign.targets[0].id
        uses = [n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == name and n is not assign.targets[0]]
        if len(uses) != 1 or not isinstance(conditional, ast.IfExp):
            continue
        suffix = report.value.args[0]
        if not (isinstance(suffix, ast.BinOp) and isinstance(suffix.op, ast.Add)
                and isinstance(suffix.right, ast.Constant) and suffix.right.value == "\n"
                and isinstance(suffix.left, ast.BinOp) and isinstance(suffix.left.op, ast.Add)
                and suffix.left.right is uses[0]):
            continue
        path = handler.name + ".path"
        if ast.unparse(conditional) != f"'' if {path} is None else ': ' + json.dumps(os.fsdecode({path}))":
            continue
        attribute = conditional.orelse.right.func
        yield attribute.end_lineno, attribute.end_col_offset - len(attribute.attr)


def verified_json_import(tree, quotes):
    # The same command may quote terminal paths and inspect build settings.
    # Keep the import in scope if even one read has another purpose.
    if not quotes or not clean_module(tree, "json"):
        return
    uses = {n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == "json"}
    if not uses:
        return
    approved = set(quotes)
    for node in module_nodes(tree):
        if isinstance(node, ast.Attribute) and (node.end_lineno, node.end_col_offset - len(node.attr)) in approved:
            uses.discard(node.value)
    if not uses:
        for n in tree.body:
            if isinstance(n, ast.Import) and len(n.names) == 1 and n.names[0].name == "json":
                yield n.end_lineno, n.end_col_offset - len("json")


def resource_managers(tree, modules, private):
    # Lifecycle ownership is independent of the spelling of the class. A
    # private manager must acquire and release the same temporary resource.
    if not clean_module(tree, "tempfile") or any(p.stem == "tempfile" for p in modules):
        return
    for cls in tree.body:
        if not isinstance(cls, ast.ClassDef) or cls.lineno not in private or cls.bases or cls.decorator_list:
            continue
        methods = {n.name: n for n in cls.body if isinstance(n, ast.FunctionDef) and not n.decorator_list}
        acquire = methods.get("__enter__")
        release = methods.get("__exit__")
        if not acquire or not release or not isinstance(acquire.body[-1], ast.Return) or dotted(acquire.body[-1].value) != "self":
            continue
        owned = {dotted(n.targets[0]) for n in acquire.body if isinstance(n, ast.Assign)
                 and len(n.targets) == 1 and isinstance(n.value, ast.Call)
                 and dotted(n.value.func) == "tempfile.TemporaryDirectory"}
        if not any(isinstance(n, ast.Expr) and isinstance(n.value, ast.Call) and
                   dotted(n.value.func) in {name + ".cleanup" for name in owned if name.startswith("self.")}
                   for n in release.body):
            continue
        # Reject even one bare constructor or reference outside a with
        # statement, including references through a local import alias.
        if exclusively_managed(cls.name, modules):
            yield cls.lineno


def exclusively_managed(name, modules):
    used = False
    for tree in modules.values():
        if any(isinstance(n, ast.alias) and n.name == name and n.asname for n in module_nodes(tree)):
            return False
        consumers = {n.context_expr.func for n in module_nodes(tree)
                     if isinstance(n, ast.withitem) and isinstance(n.context_expr, ast.Call)}
        for ref in module_nodes(tree):
            if (isinstance(ref, ast.Name) and ref.id == name) or (isinstance(ref, ast.Attribute) and ref.attr == name):
                if ref not in consumers:
                    return False
                used = True
    return used
