# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Trace source and literal uses in verification tools and reviewed generators."""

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
    # Only allow options whose effects on the selected crate and output
    # directory are known. In particular, reject cargo config overrides.
    flags = set()
    options = iter(args[1:])
    for arg in options:
        flag = constant(arg)
        if flag in flags:
            return False
        flags.add(flag)
        if flag in {"--offline", "--locked", "--release"}:
            continue
        value = next(options, None)
        if flag in {"--target", "--profile"}:
            if not isinstance(value, ast.Name) and not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*", constant(value)):
                return False
        elif flag == "--manifest-path":
            if not (cwd and isinstance(value, ast.Call) and dotted(value.func) == "str" and not value.keywords
                    and len(value.args) == 1 and relative(value.args[0], cwd) == "Cargo.toml"):
                return False
        else:
            return False
    return "--offline" in flags


def inspection_flags(node):
    # Compiler inspection may request metadata, never a custom output path.
    if not isinstance(node.op, ast.Add) or not isinstance(node.value, ast.List) or len(node.value.elts) != 2:
        return False
    option, value = node.value.elts
    if constant(option) == "--":
        choices = (value.body, value.orelse) if isinstance(value, ast.IfExp) else (value,)
        return all(constant(item) in {"--emit=llvm-ir", "--emit=llvm-ir,asm"} for item in choices)
    return (constant(option), constant(value)) in {
        ("-C", "llvm-args=-print-after=prolog-epilog"), ("-Z", "emit-stack-sizes"),
    }


def command_uses(runner, argument, definition):
    if not isinstance(argument, ast.Name):
        return False
    writes = set()
    for node in function_body(runner):
        if (isinstance(node, ast.AugAssign) and dotted(node.target) == argument.id
                and isinstance(definition, ast.Name) and definition.lineno < node.lineno < argument.lineno
                and inspection_flags(node)):
            writes.add(node.target)
    # Reject other consumers as well as mutations. An alias could edit
    # the list in place between the declaration and subprocess.run.
    if rebound(runner, argument.id, original=definition, verified_writes=writes):
        return False
    return all(n is argument for n in ast.walk(runner)
               if isinstance(n, ast.Name) and n.id == argument.id and isinstance(n.ctx, ast.Load))


def builds(call, directory, functions):
    runner = functions.get(dotted(call.func))
    if not runner or not runner.args.args:
        return False
    params = {arg.arg: arg for arg in runner.args.args}
    actual = dict(zip(params, call.args))
    for invoke in function_body(runner):
        if not isinstance(invoke, ast.Call) or dotted(invoke.func) != "subprocess.run" or len(invoke.args) != 1:
            continue
        if any(kw.arg not in {"cwd", "env", "stdout", "stderr", "timeout", "check"} for kw in invoke.keywords):
            continue
        cwd = next((dotted(kw.value) for kw in invoke.keywords if kw.arg == "cwd"), None)
        if cwd not in actual or dotted(actual[cwd]) != directory or rebound(runner, cwd, original=params[cwd]):
            continue
        command = dotted(invoke.args[0])
        if command in actual:
            return command_uses(runner, invoke.args[0], params[command]) and cargo_command(actual[command])
        definitions = [stmt for stmt in runner.body if assignment(stmt) and assignment(stmt).id == command]
        return (len(definitions) == 1 and definitions[0].lineno < invoke.lineno
                and command_uses(runner, invoke.args[0], assignment(definitions[0]))
                and cargo_command(definitions[0].value, cwd))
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


def version_literal(match, scope, roots, statements):
    # The capture is restricted to decimal digits, separators and spaces
    # inside a JavaScript constant. Never infer this from a variable name.
    if not (isinstance(match, ast.Call) and dotted(match.func) == "re.search"
            and len(match.args) == 2 and not match.keywords and isinstance(match.args[1], ast.Name)):
        return False
    pattern, input_ = match.args
    suffix = r" = (\[[\d, ]+\]);"
    text = constant(pattern)
    if not text.endswith(suffix) or not re.fullmatch(r"const [A-Z][A-Z0-9_]*", text[:-len(suffix)]):
        return False
    for node in statements:
        target = assignment(node)
        if not target or target.id != input_.id or node.lineno >= match.lineno or rebound(scope, target.id, original=target):
            continue
        call = node.value
        if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and call.func.attr == "read_text"
                and not call.args and not call.keywords):
            continue
        if any((relative(call.func.value, root) or "").endswith((".js", ".mjs", ".ts")) for root in roots):
            return True
    return False


def version_reads(scope, roots):
    # Require the read, capture and conversion in order in the same suite.
    # A branch that never executes cannot establish the origin of a value.
    yield from version_conversions(scope, roots, scope.body)
    for block in function_body(scope):
        if isinstance(block, (ast.With, ast.If)):
            yield from version_conversions(scope, roots, block.body)


def version_conversions(scope, roots, statements):
    captures = set()
    for statement in statements:
        target = assignment(statement)
        if not target:
            continue
        node = statement.value
        if version_literal(node, scope, roots, statements) and not rebound(scope, target.id, original=target):
            captures.add(target.id)
            continue
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "join"
                and constant(node.func.value) == "." and len(node.args) == 1 and not node.keywords):
            continue
        seq = node.args[0]
        if not isinstance(seq, ast.GeneratorExp) or len(seq.generators) != 1:
            continue
        step = seq.generators[0]
        if not (isinstance(step.target, ast.Name) and not step.ifs and isinstance(seq.elt, ast.Call)
                and dotted(seq.elt.func) == "str" and len(seq.elt.args) == 1 and not seq.elt.keywords
                and dotted(seq.elt.args[0]) == step.target.id):
            continue
        call = step.iter
        if not (isinstance(call, ast.Call) and dotted(call.func) == "json.loads" and not call.keywords and len(call.args) == 1):
            continue
        capture = call.args[0]
        if (isinstance(capture, ast.Subscript) and dotted(capture.value) in captures
                and isinstance(capture.slice, ast.Constant) and capture.slice.value == 1):
            yield call.func.end_lineno, call.func.end_col_offset - len("loads")


def probe_configuration(tree, modules, block, directory, after, roots):
    # Within the scratch build this literal only selects Node's loader.
    # Additional fields, computed paths and non-temporary writes stay in scope.
    for call in function_body(block):
        if not (isinstance(call, ast.Call) and call.lineno > after and isinstance(call.func, ast.Attribute)
                and call.func.attr == "write_text" and len(call.args) == 1 and not call.keywords):
            continue
        path = relative(call.func.value, directory)
        if path and PurePosixPath(path).name == "package.json" and constant(call.args[0]).strip() == '{"type":"module"}':
            yield call.args[0].lineno, call.args[0].col_offset
    if not any(p.stem in {"json", "re"} or set(p.parts) & {"json", "re"} for p in modules):
        if clean_module(tree, "json") and clean_module(tree, "re") and not rebound(tree, "str"):
            yield from version_reads(block, roots)


def exclusive_test_input(function, source, copy):
    # The path itself must never escape to a second consumer. Cargo can
    # use its filename for the copy, the test declaration and --test.
    allowed = {source}
    destination = copy.func.value
    if isinstance(destination, ast.BinOp) and isinstance(destination.op, ast.Div):
        name = destination.right
        if isinstance(name, ast.Attribute) and name.attr == "name":
            allowed.add(name.value)
    for node in ast.walk(function):
        if isinstance(node, ast.List) and [constant(a) for a in node.elts[:2]] == ["cargo", "test"]:
            for flag, value in zip(node.elts, node.elts[1:]):
                if constant(flag) == "--test" and isinstance(value, ast.Attribute) and value.attr == "stem":
                    allowed.add(value.value)
        if isinstance(node, ast.JoinedStr):
            template = "".join(constant(part) or "?" for part in node.values)
            if template.strip() != '[[test]]\nname = "?"\npath = "tests/?"':
                continue
            for part in node.values:
                if isinstance(part, ast.FormattedValue) and isinstance(part.value, ast.Attribute) and part.value.attr in {"name", "stem"}:
                    allowed.add(part.value.value)
    return all(node in allowed for node in ast.walk(function) if isinstance(node, ast.Name)
               and node.id == source.id and isinstance(node.ctx, ast.Load))


def copied_sources(path, tree, functions, roots):
    # A byte copy can explain an untracked target. It cannot establish a
    # private build, or rule out another consumer of the destination.
    directories = {root: PurePosixPath() for root in roots}
    for statement in tree.body:
        name = assignment(statement)
        if name and ast.unparse(statement.value) == "Path(__file__).resolve().parent" and not rebound(tree, name.id, original=name):
            directories[name.id] = path.parent
    for fn in functions.values():
        if not any(isinstance(n, ast.Attribute) and n.attr == "write_bytes" for n in function_body(fn)):
            continue
        stable = {name: base for name, base in directories.items() if not rebound(fn, name)}
        for call in function_body(fn):
            if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                    and call.func.attr == "write_bytes" and len(call.args) == 1 and not call.keywords):
                continue
            read = call.args[0]
            if not (isinstance(read, ast.Call) and isinstance(read.func, ast.Attribute)
                    and read.func.attr == "read_bytes" and not read.args and not read.keywords):
                continue
            source = read.func.value
            if isinstance(source, ast.Name):
                node = next((n for n in function_body(fn) if assignment(n) and assignment(n).id == source.id
                             and n.lineno < call.lineno), None)
                if not node or rebound(fn, source.id, original=assignment(node)) or not exclusive_test_input(fn, source, call):
                    continue
                source = node.value
            for root, directory in stable.items():
                file = relative(source, root)
                if file and file.endswith(".rs"):
                    yield call.lineno, str(directory / file)


def probe_sources(path, modules, private, quotes, copies):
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
    # Local variables in unrelated functions cannot replace a module
    # binding. Recheck the actual calling scope at each dispatch below.
    top = ast.Module(body=[n for n in tree.body if not isinstance(n, ast.FunctionDef)], type_ignores=[])
    functions = {f.name: f for f in tree.body if isinstance(f, ast.FunctionDef) and f.lineno in private
                 and not f.decorator_list and not rebound(top, f.name)}
    copies.extend(copied_sources(path, tree, functions, roots))
    if not roots:
        return []
    found = set()
    for function in functions.values():
        for block in function.body:
            if not isinstance(block, ast.With):
                continue
            for directory, after in temporary_packages(block):
                inputs = set(fixture_sources(block, directory, after, roots, functions))
                if inputs:
                    quotes.extend(probe_configuration(tree, modules, block, directory, after, roots))
                    found.update(inputs)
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


def static_text_sites(tree):
    # A label list is inert data. Prove its binding and each use without
    # evaluating the expression or trusting a variable's spelling.
    bindings = {target.id: node for node in tree.body if (target := assignment(node))}
    definition = bindings.get("JSON")
    if not definition or rebound(tree, "JSON", original=assignment(definition)):
        return []
    value = definition.value
    parts = (value.left, value.right) if isinstance(value, ast.BinOp) and isinstance(value.op, ast.Add) else (value,)
    for part in parts:
        if isinstance(part, ast.Name):
            prior = bindings.get(part.id)
            if not prior or prior.end_lineno >= definition.lineno or rebound(tree, part.id, original=assignment(prior)):
                return []
            part = prior.value
        if not re.fullmatch(r"[A-Za-z_, ]+", constant(part)):
            return []
    target = assignment(definition)
    sites = [(target.lineno, target.col_offset)]
    for node in tree.body:
        if not assignment(node) or node.lineno <= definition.end_lineno:
            continue
        parts = list(ast.walk(node.value))
        if all(isinstance(n, (ast.Name, ast.Load, ast.Constant, ast.Dict, ast.Tuple, ast.List, ast.BinOp, ast.Add))
               for n in parts):
            sites.extend((n.lineno, n.col_offset) for n in parts if isinstance(n, ast.Name) and n.id == "JSON")
    return sites


def option_reader(tree, fn, metadata):
    # Follow the descriptor decoder rather than accepting an object which
    # happens to expose an Extensions attribute or overloaded equality.
    imports = [a for node in tree.body if isinstance(node, ast.ImportFrom) and not node.level
               and node.module == "google.protobuf" for a in node.names
               if a.name == "message_factory" and not a.asname]
    if len(imports) != 1 or rebound(tree, "message_factory", original=imports[0]):
        return False
    readers = {target.id + ".FromString" for stmt in fn.body if (target := assignment(stmt))
               and isinstance(stmt.value, ast.Call) and dotted(stmt.value.func) == "message_factory.GetMessageClass"
               and not rebound(fn, target.id, original=target)}
    writes = [s for s in function_body(fn) if assignment(s) and assignment(s).id == metadata]
    if not writes or rebound(fn, metadata, verified_writes=[assignment(s) for s in writes]):
        return False
    for stmt in writes:
        call = stmt.value
        if not (isinstance(call, ast.Call) and dotted(call.func) in readers
                and not call.keywords and len(call.args) == 1 and isinstance(call.args[0], ast.Call)
                and dotted(call.args[0].func).endswith(".options.SerializeToString")
                and not call.args[0].args and not call.args[0].keywords):
            return False
    return True


def rejection_guard(tree, fn):
    if (fn.decorator_list or len(fn.args.args) != 1 or len(fn.body) != 1 or fn.args.posonlyargs
            or fn.args.vararg or fn.args.kwarg or fn.args.kwonlyargs or fn.args.defaults
            or rebound(tree, fn.name, original=fn)):
        return False
    guard = fn.body[0]
    if not (isinstance(guard, ast.If) and not guard.orelse and len(guard.body) == 1
            and isinstance(guard.test, ast.UnaryOp) and isinstance(guard.test.op, ast.Not)
            and dotted(guard.test.operand) == fn.args.args[0].arg and isinstance(guard.body[0], ast.Raise)
            and guard.body[0].cause is None):
        return False
    error = guard.body[0].exc
    return (isinstance(error, ast.Call) and dotted(error.func) == "ValueError"
            and not error.keywords and len(error.args) == 1 and bool(constant(error.args[0])))


def option_assertion(stmt, guards, fields):
    if not (fields and isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call)
            and dotted(stmt.value.func) in guards and not stmt.value.keywords and len(stmt.value.args) == 1):
        return None
    expr = stmt.value.args[0]
    if (isinstance(expr, ast.Compare) and len(expr.ops) == 1 and isinstance(expr.ops[0], ast.Eq)
            and isinstance(expr.left, ast.Name) and expr.left.id in fields
            and isinstance(expr.comparators[0], ast.Constant) and isinstance(expr.comparators[0].value, bytes)):
        return fields[expr.left.id], expr.comparators[0]


def option_assertions(tree, approved):
    # The literal is consumed only by equality. The generated value must
    # still come from the descriptor. Never authorize a whole line or call.
    guards = {fn.name for fn in approved if isinstance(fn, ast.FunctionDef) and rejection_guard(tree, fn)}
    if not guards:
        return
    for fn in approved:
        for block in function_body(fn):
            if not isinstance(block, ast.If):
                continue
            fields = {}
            for stmt in block.body:
                target = assignment(stmt)
                if target and isinstance(stmt.value, ast.Subscript):
                    field = stmt.value.value
                    if (isinstance(field, ast.Attribute) and field.attr == "Extensions"
                            and isinstance(field.value, ast.Name) and isinstance(stmt.value.slice, ast.Name)
                            and not rebound(fn, target.id, original=target)):
                        fields[target.id] = field.value.id
                check = option_assertion(stmt, guards, fields)
                if check and option_reader(tree, fn, check[0]):
                    # The scanner emits a token for the b prefix before the quote.
                    literal = check[1]
                    yield literal.lineno, literal.col_offset + 1
