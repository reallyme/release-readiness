# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Recognize guarded command entry points and their private status types."""

import ast
import hashlib
import json
import re

from protobuf_python_calls import function_body, module_nodes, rebound
from protobuf_python_commands import clean_module, dotted, statement_is


def site(call):
    return call.func.end_lineno, call.func.end_col_offset - len(call.func.attr)


def expression(node, text):
    return isinstance(node, ast.AST) and ast.dump(node) == ast.dump(ast.parse(text, mode="eval").body)


def reflective_access(tree, *, verified=()):
    # Reflective access can register a handler without a Name load.
    dynamic = {"eval", "exec", "getattr", "globals", "locals", "vars", "__dict__", "__import__", "__globals__"}
    return any(isinstance(n, ast.Name) and n.id in dynamic or isinstance(n, ast.Attribute) and n.attr in dynamic
           or isinstance(n, ast.alias) and n.name in dynamic for n in module_nodes(tree) if n not in verified)


def only_use(scope, name, original, uses):
    """Require every read of a binding to end at one of the specified sites."""
    return (not rebound(scope, name, original=original)
            and {n for n in ast.walk(scope) if isinstance(n, ast.Name) and n.id == name and n is not original} == uses)


def literal_exits(owner):
    members = {}
    body = owner.body[1:] if ast.get_docstring(owner) is not None else owner.body
    for stmt in body:
        if not (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name)
                and stmt.targets[0].id.isupper() and isinstance(stmt.value, ast.Constant)
                and type(stmt.value.value) is int and 0 <= stmt.value.value <= 255
                and stmt.targets[0].id not in members and stmt.value.value not in members.values()):
            return {}
        members[stmt.targets[0].id] = stmt.value.value
    return members if 0 in members.values() else {}


def status_driver(tree, guard, defs, shadowed):
    # A command's direct exit status may be an IntEnum. Require the actual
    # parser-to-driver edge and account for every member at an exit or return.
    if {"argparse", "enum", "subprocess"} & shadowed or len(guard.body) < 4 or reflective_access(tree):
        return None
    if (not clean_module(tree, "argparse") or not clean_module(tree, "subprocess")
            or rebound(tree, "SystemExit") or rebound(tree, "__name__")):
        return None
    start, *body, stop = guard.body
    if not (isinstance(start, ast.Assign) and len(start.targets) == 1 and isinstance(start.targets[0], ast.Name)
            and isinstance(start.value, ast.Call) and dotted(start.value.func) == "argparse.ArgumentParser"
            and isinstance(stop, ast.Raise) and not stop.cause and isinstance(stop.exc, ast.Call)
            and dotted(stop.exc.func) == "SystemExit" and not stop.exc.keywords and len(stop.exc.args) == 1):
        return None
    parser = start.targets[0]
    invocation = stop.exc.args[0]
    if (not isinstance(invocation, ast.Call) or not isinstance(invocation.func, ast.Name)
            or len(invocation.args) != 1 or not isinstance(invocation.args[0], ast.Attribute) or invocation.keywords):
        return None
    driver = defs.get(invocation.func.id)
    if (not isinstance(driver, ast.FunctionDef) or driver.decorator_list or not isinstance(driver.returns, ast.Name)
            or not only_use(tree, driver.name, driver, {invocation.func}) or not isinstance(driver.body[-1], ast.Return)):
        return None
    owner = defs.get(driver.returns.id)
    if (not isinstance(owner, ast.ClassDef) or owner.decorator_list or owner.keywords
            or [dotted(b) for b in owner.bases] != ["IntEnum"] or getattr(owner, "type_params", ())):
        return None
    imports = [a for n in tree.body if isinstance(n, ast.ImportFrom) and n.module == "enum" and not n.level
               for a in n.names if a.name == "IntEnum" and not a.asname]
    if len(imports) != 1 or rebound(tree, "IntEnum", original=imports[0]):
        return None
    branches = []
    if isinstance(body[-1], ast.If):
        check = body.pop()
        if (check.orelse or len(check.body) != 1 or not isinstance(check.test, ast.UnaryOp)
                or not isinstance(check.test.op, ast.Not) or not isinstance(check.test.operand, ast.Compare)
                or not any(ast.dump(n) == ast.dump(invocation.args[0]) for n in ast.walk(check.test.operand))):
            return None
        branch = check.body[0]
        if (not isinstance(branch, ast.Raise) or branch.cause or not isinstance(branch.exc, ast.Call)
                or dotted(branch.exc.func) != "SystemExit" or branch.exc.keywords or len(branch.exc.args) != 1):
            return None
        branches.append(branch.exc.args[0])
    parsed = body.pop()
    if (not isinstance(parsed, ast.Assign) or len(parsed.targets) != 1 or not isinstance(parsed.targets[0], ast.Name)
            or not statement_is(parsed, f"{parsed.targets[0].id} = {parser.id}.parse_args()")
            or not body or dotted(invocation.args[0].value) != parsed.targets[0].id
            or rebound(tree, parsed.targets[0].id, original=parsed.targets[0])):
        return None
    for stmt in body:
        if not (isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call)
                and dotted(stmt.value.func) == parser.id + ".add_argument"):
            return None
    if not only_use(tree, parser.id, parser, {parsed.value.func.value, *(s.value.func.value for s in body)}):
        return None
    nodes = tuple(function_body(driver))
    if not any(isinstance(n, ast.Call) and dotted(n.func) == "subprocess.run" for n in nodes):
        return None
    if any(isinstance(n, (ast.Yield, ast.YieldFrom)) for n in nodes):
        return None
    branches.extend(n.value for n in nodes if isinstance(n, ast.Return))
    if not all(isinstance(b, ast.Attribute) and dotted(b.value) == owner.name for b in branches):
        return None
    if not only_use(tree, owner.name, owner, {driver.returns, *(b.value for b in branches)}):
        return None
    return owner if {b.attr for b in branches} == literal_exits(owner).keys() else None


def fixture_writer(tree, guard, defs, shadowed):
    # Only a closed, literal matrix of input/output file names under a
    # checkout-local fixture directory establishes this developer command.
    if "pathlib" in shadowed or len(guard.body) < 2 or rebound(tree, "__file__") or rebound(tree, "__name__"):
        return False
    imports = [a for n in tree.body if isinstance(n, ast.ImportFrom) and n.module == "pathlib" and not n.level
               for a in n.names if a.name == "Path" and not a.asname]
    if len(imports) != 1 or rebound(tree, "Path", original=imports[0]):
        return False
    calls = [s.value for s in guard.body if isinstance(s, ast.Expr) and isinstance(s.value, ast.Call)]
    if (len(calls) != len(guard.body) or not isinstance(calls[0].func, ast.Name)
            or not all(dotted(c.func) == calls[0].func.id and not c.keywords and len(c.args) >= 2
                       and all(isinstance(a, ast.Constant) and isinstance(a.value, str)
                               and re.fullmatch(r"[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+", a.value) for a in c.args[:2])
                       for c in calls)):
        return False
    fn = defs.get(calls[0].func.id)
    if (not isinstance(fn, ast.FunctionDef) or fn.decorator_list or len(fn.args.args) < 2 or fn.args.posonlyargs
            or fn.args.vararg or fn.args.kwarg or fn.args.kwonlyargs or fn.args.defaults
            or any(len(call.args) != len(fn.args.args) for call in calls)
            or any(not isinstance(arg, ast.Constant) and not (
                isinstance(arg, ast.Call) and isinstance(arg.func, ast.Attribute)
                and not arg.args and not arg.keywords and isinstance(arg.func.value, ast.Name))
                for call in calls for arg in call.args[2:])
            or not only_use(tree, fn.name, fn, {c.func for c in calls}) or not isinstance(fn.returns, ast.Constant)
            or fn.returns.value is not None or any(isinstance(n, (ast.Yield, ast.YieldFrom, ast.Return))
                                                   for n in ast.walk(fn))):
        return False
    paths = {}
    for n in function_body(fn):
        if not (isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
                and n.func.attr in {"read_bytes", "write_bytes"} and isinstance(n.func.value, ast.BinOp)):
            continue
        file = n.func.value
        if (not isinstance(file.op, ast.Div) or not isinstance(file.left, ast.Name)
                or not isinstance(file.right, ast.Name) or n.func.attr in paths):
            return False
        paths[n.func.attr] = file
    if set(paths) != {"read_bytes", "write_bytes"}:
        return False
    source, output = paths["read_bytes"], paths["write_bytes"]
    for arg, file in zip(fn.args.args, (source, output)):
        if not only_use(fn, arg.arg, arg, {file.right}):
            return False
    root = defs.get(source.left.id)
    return (output.left.id == source.left.id and isinstance(root, ast.Assign) and len(root.targets) == 1
            and only_use(tree, source.left.id, root.targets[0], {source.left, output.left})
            and isinstance(root.value, ast.BinOp) and isinstance(root.value.op, ast.Div)
            and ast.dump(root.value.left) == ast.dump(ast.parse("Path(__file__).resolve().parents[1]", mode="eval").body)
            and isinstance(root.value.right, ast.Constant) and isinstance(root.value.right.value, str)
            and re.fullmatch(r"(?:vectors|fixtures)(?:/[a-zA-Z0-9_-]+)*", root.value.right.value) is not None)


def local_process(tree, main, shadowed):
    # A thin stderr/exit facade can delegate environment checks to one
    # private zero-argument validator. Do not infer this from a print alone.
    if "sys" in shadowed or not clean_module(tree, "sys") or rebound(tree, "print"):
        return False
    calls = [n for n in function_body(main) if isinstance(n, ast.Call)]
    if not any(dotted(c.func) == "print" and any(k.arg == "file" and dotted(k.value) == "sys.stderr"
                                                for k in c.keywords) for c in calls):
        return False
    if ("os" not in shadowed and clean_module(tree, "os") and len(main.body) == 2
            and isinstance(main.body[0], ast.Try) and len(main.body[0].body) == 1):
        action = main.body[0].body[0]
        if (isinstance(action, ast.Expr) and isinstance(action.value, ast.Call)
                and isinstance(action.value.func, ast.Name) and not action.value.args and not action.value.keywords):
            for fn in tree.body:
                if (isinstance(fn, ast.FunctionDef) and fn.name == action.value.func.id
                        and not fn.decorator_list and not list(ast.iter_child_nodes(fn.args))
                        and only_use(tree, fn.name, fn, {action.value.func})
                        and not any(isinstance(n, (ast.Return, ast.Yield, ast.YieldFrom)) for n in ast.walk(fn))
                        and any(isinstance(c, ast.Call) and dotted(c.func) == "os.environ.get" for c in function_body(fn))):
                    return True
    if "pathlib" in shadowed:
        return False
    imports = [a for n in tree.body if isinstance(n, ast.ImportFrom) and n.module == "pathlib" and not n.level
               for a in n.names if a.name == "Path" and not a.asname]
    if len(imports) != 1 or rebound(tree, "Path", original=imports[0]):
        return False
    for block in main.body:
        if not isinstance(block, ast.Try):
            continue
        for stmt in block.body:
            if not (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name)):
                continue
            output = stmt.targets[0]
            if (statement_is(stmt, f"{output.id} = Path(sys.argv[2]).resolve()")
                    and not rebound(main, output.id, original=output)
                    and any(dotted(c.func) == output.id + ".write_text" for c in calls)):
                return True
    return False


def parser_hook(tree, main, shadowed):
    # A single optional vector is the standard argparse testing seam. Its
    # only use must feed parse_args on the factory's exact parser instance.
    if "argparse" in shadowed or not clean_module(tree, "argparse"):
        return None
    if ast.dump(main.args) != ast.dump(ast.parse("def f(argv: list[str] | None = None): pass").body[0].args):
        return None
    if any(rebound(tree, n) for n in ("list", "str")):
        return None
    arg = main.args.args[0]
    calls = [c for c in function_body(main) if isinstance(c, ast.Call) and isinstance(c.func, ast.Attribute)
             and c.func.attr == "parse_args" and not c.keywords and len(c.args) == 1 and dotted(c.args[0]) == arg.arg]
    if len(calls) != 1 or not only_use(main, arg.arg, arg, {calls[0].args[0]}):
        return None
    source = calls[0].func.value
    if not isinstance(source, ast.Call) or source.args or source.keywords or not isinstance(source.func, ast.Name):
        return None
    for factory in tree.body:
        if not isinstance(factory, ast.FunctionDef) or factory.name != source.func.id or factory.decorator_list:
            continue
        if not only_use(tree, factory.name, factory, {source.func}) or list(ast.iter_child_nodes(factory.args)):
            return None
        start, end = factory.body[0], factory.body[-1]
        if not (isinstance(start, ast.Assign) and len(start.targets) == 1 and isinstance(start.targets[0], ast.Name)
                and isinstance(start.value, ast.Call) and isinstance(start.value.func, ast.Name)
                and isinstance(end, ast.Return) and dotted(end.value) == start.targets[0].id
                and not rebound(factory, start.targets[0].id, original=start.targets[0])
                and [n for n in ast.walk(factory) if isinstance(n, (ast.Return, ast.Yield, ast.YieldFrom))] == [end]):
            return None
        operations = {n.func.value for n in function_body(factory) if isinstance(n, ast.Call)
                      and isinstance(n.func, ast.Attribute) and n.func.attr in {"add_argument", "add_subparsers"}
                      and dotted(n.func.value) == start.targets[0].id}
        if not operations or not only_use(factory, start.targets[0].id, start.targets[0], operations | {end.value}):
            return None
        for owner in tree.body:
            if not (isinstance(owner, ast.ClassDef) and owner.name == start.value.func.id and not owner.decorator_list
                    and not owner.keywords and [dotted(base) for base in owner.bases] == ["argparse.ArgumentParser"]
                    and only_use(tree, owner.name, owner, {start.value.func}) and len(owner.body) == 1):
                continue
            fn = owner.body[0]
            if (isinstance(fn, ast.FunctionDef) and fn.name == "error" and not fn.decorator_list
                    and len(fn.body) == 1 and isinstance(fn.body[0], ast.Raise)
                    and not any(isinstance(n, ast.Name) and n.id == "self" for n in ast.walk(fn.body[0]))
                    and ast.dump(fn.args) == ast.dump(ast.parse("def f(self, message: str): pass").body[0].args)):
                return fn
    return None


def command_statuses(modules, candidates, roots, definitions, users, isolated):
    shadowed = {p.stem for p in modules} | {part for p in modules for part in p.parent.parts}
    for path in candidates.keys() & roots.keys():
        if users[path.stem] - isolated:
            continue
        tree = modules[path]
        defs = definitions(tree)
        main = defs.get("main")
        if isinstance(main, ast.FunctionDef) and main in candidates[path]:
            method = parser_hook(tree, main, shadowed)
            if method:
                candidates[path].add(method)
        elif "main" not in defs:
            status = status_driver(tree, next(iter(roots[path])), defs, shadowed)
            if status:
                candidates[path].add(status)


def fixture_literals(tree, path, modules, cases, users, definitions):
    # Test cases can delegate creation of input bytes to a helper. Only the
    # literal dump in the returned byte expression belongs to that fixture.
    if (not cases or users["*"] or users[path.stem] - {path} or not clean_module(tree, "json")
            or any(p.stem == "json" or "json" in p.parts for p in modules)):
        return
    callees = {c.func for case in cases for c in ast.walk(case) if isinstance(c, ast.Call)}
    for fn in tree.body:
        if (not isinstance(fn, ast.FunctionDef) or fn.decorator_list or definitions.get(fn.name) is not fn
                or not isinstance(fn.body[-1], ast.Return) or not isinstance(fn.body[-1].value, ast.Call)
                or rebound(tree, fn.name, original=fn)):
            continue
        reads = {n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == fn.name}
        if not reads or not reads <= callees:
            continue
        value = fn.body[-1].value
        # Either return the bytes directly or pass them to the imported
        # implementation under test. A production import vetoes both.
        if isinstance(value.func, ast.Name):
            imports = [a for n in tree.body if isinstance(n, ast.ImportFrom) and not n.level and n.module
                       and path.with_name(n.module + ".py") in modules
                       for a in n.names if a.name == value.func.id and not a.asname]
            if (len(imports) != 1 or rebound(tree, value.func.id, original=imports[0])
                    or len(value.args) != 2 or value.keywords or not isinstance(value.args[1], ast.Call)):
                continue
            value = value.args[1]
        if (not isinstance(value.func, ast.Attribute) or value.func.attr != "encode"
                or len(value.args) != 1 or value.keywords or not isinstance(value.args[0], ast.Constant)
                or value.args[0].value not in {"utf-8", "ascii"}):
            continue
        call = value.func.value
        if (isinstance(call, ast.Call) and dotted(call.func) == "json.dumps" and len(call.args) == 1
                and isinstance(call.args[0], (ast.Dict, ast.Name)) and all(
                    k.arg == "separators" and ast.dump(k.value) == ast.dump(ast.parse("(',', ':')", mode="eval").body)
                    for k in call.keywords)):
            yield call.func.end_lineno, call.func.end_col_offset - len(call.func.attr)


def temporary_source(fn):
    # A tool may extract its inputs beneath a TemporaryDirectory.
    # The context manager yields only its nested path and guarantees removal
    # of its import search path even when an exception leaves the context.
    body = fn.body[1:] if ast.get_docstring(fn) is not None else fn.body
    if len(body) != 1 or not isinstance(body[0], ast.With) or len(body[0].items) != 1:
        return False
    item = body[0].items[0]
    if (not isinstance(item.context_expr, ast.Call)
            or dotted(item.context_expr.func) != "tempfile.TemporaryDirectory"
            or not isinstance(item.optional_vars, ast.Name) or item.context_expr.args
            or any(k.arg != "prefix" or not isinstance(k.value, ast.Constant)
                   or not isinstance(k.value.value, str) for k in item.context_expr.keywords)):
        return False
    statements = body[0].body
    if (len(statements) < 5 or not isinstance(statements[-1], ast.Try) or not statements[-1].finalbody
            or not statement_is(statements[0], f"directory = Path({item.optional_vars.id})")
            or not statement_is(statements[-2], "sys.path.insert(0, scripts)")
            or not statement_is(statements[-1].finalbody[0], "sys.path.remove(scripts)")):
        return False
    group = [stmt for stmt in statements if statement_is(stmt, "source = directory / 'source'")
             or statement_is(stmt, "scripts = str(source / 'scripts')")]
    if len(group) != 2 or not statement_is(group[0], "source = directory / 'source'"):
        return False
    for target in (item.optional_vars, statements[0].targets[0], *(stmt.targets[0] for stmt in group)):
        if rebound(fn, target.id, original=target):
            return False
    if not only_use(fn, "scripts", group[1].targets[0], {
            statements[-2].value.args[1], statements[-1].finalbody[0].value.args[0]}):
        return False
    results = [n for n in ast.walk(fn) if isinstance(n, (ast.Yield, ast.YieldFrom, ast.Return))]
    return (len(results) == 1 and isinstance(results[0], ast.Yield) and dotted(results[0].value) == "source"
            and results[0] in ast.walk(statements[-1]))


def regex_positions(tree, source):
    # A raw counted range passed directly to the standard regex compiler
    # cannot be a JSON array. Do not infer this from the literal alone.
    ranges = r"\[0-9[A-Za-z0-9-]*\](?:\{\d+\}|\+)"
    pattern = re.compile(ranges + r"(?:\\\." + ranges + r")*(?:\(\?:" + ranges + r"\)\?)?(?:\\Z)?")
    # Decimal validators may prohibit a leading zero and bound the
    # number of following digits. Both classes must be digit ranges.
    decimal = re.compile(r"(?:\[1-9\])?\[0-9\]\{[0-9]+,[0-9]+\}")
    identifier = re.compile(r"\[0-9\]\[[A-Za-z0-9.+-]+\]\{[0-9]+,[0-9]+\}")
    lines = source.encode().split(b"\n")

    def quote_column(arg):
        prefix = lines[arg.lineno - 1][arg.col_offset:arg.col_offset + 1]
        return arg.col_offset + int(prefix.lower() == b"r")

    return [(arg.lineno, quote_column(arg))
            for call in module_nodes(tree)
            if isinstance(call, ast.Call)
            if dotted(call.func) in ("re.compile", "re.fullmatch") for arg in call.args[:1]
            if isinstance(arg, ast.Constant) and isinstance(arg.value, str)
            and (pattern.fullmatch(arg.value) or decimal.fullmatch(arg.value) or identifier.fullmatch(arg.value))
            if arg.lineno == arg.end_lineno]


def collected_cases(modules):
    """Match the pytest 9.2 collection, including the original source of each case.

    The 350 parametrized items resolve to 199 distinct functions in the
    installed-wheel job. Only declaration lines within those functions are
    local. Module-level helpers, codecs and structural checks remain governed.
    """
    evidence = {}
    declarations = {}
    for path, tree in modules.items():
        if str(path.parent) != "packages/python/tests" or not path.name.startswith("test_"):
            continue
        cases = {}
        for node in tree.body:
            if not isinstance(node, ast.FunctionDef) or not node.name.startswith("test_"):
                continue
            if node.name in cases:
                return {}
            cases[node.name] = sorted(
                child.lineno for child in ast.walk(node)
                if isinstance(child, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
            )
        evidence[path.name] = cases
        declarations[path] = {line for lines in cases.values() for line in lines}
    observation = hashlib.sha256(json.dumps(evidence, sort_keys=True).encode()).hexdigest()
    if observation != "968d934cf6fab55c4104559f8db38bd73ece67bcdfff8cba9429a7e26cdc0da6":
        return {}
    return declarations


def example_calls(body):
    """Only direct evaluations count. Nested definitions, branches and callbacks may never run."""
    for statement in body:
        if isinstance(statement, ast.With):
            yield from example_calls(statement.body)
            continue
        if isinstance(statement, ast.Raise):
            break
        if isinstance(statement, ast.Assert):
            value = statement.test
            if isinstance(value, ast.Compare):
                value = value.left
        elif isinstance(statement, (ast.Assign, ast.Expr, ast.Return)):
            value = statement.value
        else:
            continue
        if isinstance(value, ast.Attribute):
            value = value.value
        if isinstance(value, ast.Call):
            if isinstance(value.func, ast.Name):
                yield value.func.id
            elif isinstance(value.func, ast.Attribute) and value.func.attr in {"skip", "xfail", "exit"}:
                break
        if isinstance(statement, ast.Return):
            break


def installed_example_calls(modules, cases):
    """Follow calls made by the installed wheel's executable and collected tests.

    The caller verifies the workflow, wheel packaging and full importer graph.
    Limit this to functions invoked by name. A documented but unused example,
    a data declaration or a codec still needs independent evidence.
    """
    result = {}
    directory = "examples/quickstart/python"
    scripts = {path.stem: path for path in modules if str(path.parent) == directory}
    root = scripts.get("quickstart")
    if root is None or not cases:
        return result
    main = modules[root]
    launch = ast.parse('if __name__ == "__main__": print(run())').body[0]
    if not main.body or ast.dump(main.body[-1]) != ast.dump(launch):
        return result
    run = [node for node in main.body if isinstance(node, ast.FunctionDef) and node.name == "run"]
    if len(run) != 1 or run[0].decorator_list or rebound(main, "run", original=run[0]):
        return result
    result[root] = {run[0].lineno}
    for path, lines in [(root, result[root]), *cases.items()]:
        tree = modules[path]
        called = {
            name for node in tree.body
            if isinstance(node, ast.FunctionDef) and node.lineno in lines and not node.decorator_list
            for name in example_calls(node.body)
        }
        for statement in tree.body:
            if not isinstance(statement, ast.ImportFrom) or statement.level:
                continue
            target = scripts.get(statement.module)
            if not target or target == root:
                continue
            names = {item.name for item in statement.names
                     if not item.asname and item.name in called and not rebound(tree, item.name, original=item)}
            for node in modules[target].body:
                if (isinstance(node, ast.FunctionDef) and not node.decorator_list
                        and node.name in names and not rebound(modules[target], node.name, original=node)):
                    result.setdefault(target, set()).add(node.lineno)
    return result


def utf16_sites(source, positions):
    # CPython reports byte columns, while the source scanner uses UTF-16.
    if not positions:
        return []
    raw = source.encode()
    starts = [0, *(i + 1 for i, byte in enumerate(raw) if byte == 10)]
    # Walk the bytes once, even with many expressions on the same line.
    offsets = [0] * len(positions)
    cursor = units = 0
    for index, (line, column) in sorted(enumerate(positions), key=lambda pair: pair[1]):
        end = starts[line - 1] + column
        units += len(raw[cursor:end].decode().encode("utf-16-le")) // 2
        offsets[index] = units
        cursor = end
    return offsets
