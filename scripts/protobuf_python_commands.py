# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Analyze command-local workers, diagnostics and resource ownership."""

import ast
import hashlib

from protobuf_python_calls import (binding, bound_pattern, function_body, functions, module_nodes,
                                   parameter_use, pool_callbacks, rebound)


def dotted(node):
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    return ".".join([node.id, *reversed(parts)]) if isinstance(node, ast.Name) else ""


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


def fixed_rejection(stmt):
    if not isinstance(stmt, ast.Raise) or stmt.cause:
        return False
    error = stmt.exc
    return (isinstance(error, ast.Call) and isinstance(error.func, ast.Name) and not error.keywords
            and len(error.args) == 1 and isinstance(error.args[0], ast.Constant)
            and isinstance(error.args[0].value, str))


def duplicate_guard(fn):
    # The callback must return precisely the original members. A rename,
    # coercion or default would define a projection of its own.
    if len(fn.body) != 3:
        return False
    init, loop, result = fn.body
    if not (isinstance(init, (ast.Assign, ast.AnnAssign)) and isinstance(init.value, ast.Dict)
            and not init.value.keys and isinstance(loop, ast.For) and not loop.orelse
            and len(loop.body) == 2 and isinstance(loop.target, ast.Tuple)
            and len(loop.target.elts) == 2 and isinstance(result, ast.Return)):
        return False
    targets = init.targets if isinstance(init, ast.Assign) else [init.target]
    if len(targets) != 1 or not all(isinstance(t, ast.Name) for t in [*targets, *loop.target.elts]):
        return False
    output = targets[0].id
    key, value = (t.id for t in loop.target.elts)
    source = fn.args.args[0].arg
    check, store = loop.body
    return (len({output, source, key, value}) == 4 and dotted(loop.iter) == source
            and isinstance(check, ast.If) and not check.orelse and len(check.body) == 1
            and fixed_rejection(check.body[0]) and ast.unparse(check.test) == f"{key} in {output}"
            and ast.unparse(store) == f"{output}[{key}] = {value}" and dotted(result.value) == output)


def json_validation_hooks(tree):
    # Only the callback reference at the call site is consumed. Keep the
    # decoder and any other references subject to their independent checks.
    if not clean_module(tree, "json"):
        return set()
    nodes = module_nodes(tree)
    calls = [n for n in nodes if isinstance(n, ast.Call) and dotted(n.func) == "json.loads"]
    receivers = {call.func.value for call in calls}
    receivers.update(n.value for n in nodes if isinstance(n, ast.Attribute) and n.attr == "JSONDecodeError")
    reflective = {"eval", "exec", "__import__", "globals", "locals", "vars", "setattr", "delattr"}
    if not calls or any(isinstance(n, ast.Name) and (n.id in reflective or n.id == "json" and n not in receivers)
                        or isinstance(n, ast.alias) and n.name in reflective
                        or isinstance(n, ast.Attribute) and n.attr in reflective for n in nodes):
        return set()
    hooks = {}
    for fn in tree.body:
        if not isinstance(fn, ast.FunctionDef) or fn.decorator_list:
            continue
        args = fn.args
        if args.posonlyargs or args.vararg or args.kwarg or args.kwonlyargs or args.defaults or len(args.args) != 1:
            continue
        if len(fn.body) == 1 and fixed_rejection(fn.body[0]):
            hooks[fn.name] = "parse_constant"
        elif duplicate_guard(fn):
            hooks[fn.name] = "object_pairs_hook"
    consumed = set()
    for call in calls:
        if len(call.args) != 1 or isinstance(call.args[0], ast.Starred):
            continue
        keys = {k.arg for k in call.keywords}
        if len(keys) != len(call.keywords) or not keys <= {"parse_constant", "object_pairs_hook"}:
            continue
        if all(isinstance(k.value, ast.Name) and hooks.get(k.value.id) == k.arg for k in call.keywords):
            consumed.update(k.value for k in call.keywords)
    return consumed


def dictionary_result(fn):
    # The receiver of items() must originate in a dictionary literal. A
    # method with this spelling on an unknown request can return anything.
    if not fn or list(ast.iter_child_nodes(fn.args)) or not isinstance(fn.body[-1], ast.Return):
        return False
    result = fn.body[-1].value
    if any(isinstance(n, (ast.Yield, ast.YieldFrom, ast.Return)) and n is not fn.body[-1]
           for n in function_body(fn)):
        return False
    if isinstance(result, ast.Dict):
        return True
    if not isinstance(result, ast.Name):
        return False
    return any(isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.value, ast.Dict)
               and dotted(n.targets[0]) == result.id and not rebound(fn, result.id, original=n.targets[0])
               for n in fn.body)


def dictionary_items(tree, guard, iterable, factories):
    if not (isinstance(iterable, ast.Call) and not iterable.args and not iterable.keywords
            and isinstance(iterable.func, ast.Attribute) and iterable.func.attr == "items"):
        return False
    source = iterable.func.value
    if isinstance(source, ast.Name):
        writes = [n for n in guard.body if isinstance(n, ast.Assign) and len(n.targets) == 1
                  and dotted(n.targets[0]) == source.id and n.lineno < iterable.lineno]
        if len(writes) != 1 or rebound(tree, source.id, original=writes[0].targets[0]):
            return False
        source = writes[0].value
    if isinstance(source, ast.Dict):
        return True
    if not (isinstance(source, ast.Call) and not source.args and not source.keywords):
        return False
    factory = factories.get(dotted(source.func))
    return dictionary_result(factory) and not rebound(tree, factory.name, original=factory)


def status_tuple(node):
    if not (isinstance(node, ast.Tuple) and len(node.elts) >= 2
            and isinstance(node.elts[0], ast.Constant) and isinstance(node.elts[0].value, str)):
        return False
    for value in ast.walk(node):
        if isinstance(value, ast.Call):
            if dotted(value.func) != "tuple" or value.keywords or len(value.args) != 1:
                return False
        elif not isinstance(value, (ast.Tuple, ast.Load, ast.Name, ast.Constant)):
            return False
    return True


def status_worker(fn):
    # One unpack of the (key, value) pair and uniform, tagged tuple returns
    # distinguish a local batch status from a forwarded request or response.
    if len(fn.args.args) != 1 or not isinstance(fn.body[-1], ast.Return):
        return False
    parameter = fn.args.args[0].arg
    nodes = tuple(ast.walk(fn))
    uses = [n for n in nodes if isinstance(n, ast.Name) and n.id == parameter]
    if len(uses) != 1:
        return False
    pair = next((n.targets[0] for n in fn.body if isinstance(n, ast.Assign)
                 and len(n.targets) == 1 and n.value is uses[0]), None)
    if not isinstance(pair, ast.Tuple) or len(pair.elts) != 2:
        return False
    if any(not isinstance(n, (ast.Tuple, ast.Name, ast.Store)) for n in ast.walk(pair)):
        return False
    if any(isinstance(n, (ast.Yield, ast.YieldFrom, ast.Lambda, ast.ClassDef, *functions)) and n is not fn for n in nodes):
        return False
    returns = [n.value for n in nodes if isinstance(n, ast.Return)]
    return all(status_tuple(t) for t in returns) and len({len(t.elts) for t in returns}) == 1


def worker_inputs(tree, guard, helpers, internal):
    callbacks = pool_callbacks(tree)
    if not callbacks or rebound(tree, "tuple"):
        return
    factories = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef) and n.lineno in internal}
    batches = {n.args[0] for n in ast.walk(guard) if isinstance(n, ast.Call) and len(n.args) == 2
               and not n.keywords and n.args[0] in callbacks and dictionary_items(tree, guard, n.args[1], factories)}
    for fn in helpers:
        uses = {n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == fn.name}
        if not uses or not uses <= batches or rebound(tree, fn.name, original=fn) or not status_worker(fn):
            continue
        nodes = tuple(ast.walk(fn))
        names = {n.id for n in nodes if isinstance(n, ast.Name)}
        names.update(n.attr for n in nodes if isinstance(n, ast.Attribute))
        names.update(n.arg for n in nodes if isinstance(n, ast.keyword) and n.arg)
        names.update(n.value for n in nodes if isinstance(n, ast.Constant)
                     and isinstance(n.value, str) and n.value.isidentifier())
        for name in sorted(names):
            yield fn.lineno, name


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


def json_consumers(tree, quotes, cases=()):
    # A resolved import is redundant only when *every* consumer is either
    # approved independently or covered by an actual codec diagnostic.
    if not clean_module(tree, "json"):
        return []
    uses = {n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == "json"}
    if not uses or any(isinstance(n, ast.alias) and n.name == "*" for n in module_nodes(tree)):
        return []
    approved = set(quotes)
    # Assertion bodies are already excluded from the token stream. Check all
    # references outside them, including separately proven fixture helpers.
    test_nodes = {n for case in cases for n in ast.walk(case)}
    calls = []
    for node in module_nodes(tree):
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                and node.func.value in uses and node.func.attr in {"load", "loads", "dump", "dumps"}):
            continue
        uses.remove(node.func.value)
        site = node.func.end_lineno, node.func.end_col_offset - len(node.func.attr)
        if site not in approved and node not in test_nodes:
            calls.append(site)
    if not uses:
        for n in tree.body:
            if isinstance(n, ast.Import) and len(n.names) == 1 and n.names[0].name == "json":
                return [(n.end_lineno, n.end_col_offset - len("json")), *calls]
    return []


def identity_methods(owner):
    # __enter__ may return a proxy. Only the manager itself can justify a
    # call on a method declared by this class.
    if not isinstance(owner, ast.ClassDef) or owner.bases or owner.keywords or owner.decorator_list:
        return None
    methods = {}
    for stmt in owner.body:
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant) and isinstance(stmt.value.value, str):
            continue
        if not isinstance(stmt, ast.FunctionDef) or stmt.name in methods:
            return None
        methods[stmt.name] = stmt
    if "__enter__" not in methods or "__exit__" not in methods:
        return None
    if methods.keys() & {"__new__", "__getattribute__"} or any(
            methods[name].decorator_list for name in ("__enter__", "__exit__")):
        return None
    enter = methods["__enter__"]
    args = enter.args.posonlyargs + enter.args.args
    if len(args) != 1 or args[0].arg != "self" or rebound(enter, "self", original=args[0], member="__enter__"):
        return None
    if not isinstance(enter.body[-1], ast.Return) or any(
            isinstance(n, (ast.Yield, ast.YieldFrom)) or
            isinstance(n, ast.Return) and dotted(n.value) != "self" for n in function_body(enter)):
        return None
    for n in ast.walk(owner):
        if isinstance(n, ast.Attribute) and not isinstance(n.ctx, ast.Load) and dotted(n.value) == "self":
            if n.attr in methods or n.attr in {"__class__", "__dict__"}:
                return None
        if isinstance(n, ast.Call) and dotted(n.func) in {"setattr", "delattr", "object.__setattr__"}:
            return None
    return methods


def managed_dispatch(scope, body, handle, path, bindings, candidates):
    # Accept only method dispatch, optionally through one private helper.
    # A capture, bare return or alias leaves the receiver unproven.
    name = handle.id if isinstance(handle, ast.Name) else handle.arg
    if rebound(body, name, original=handle) or any(
            isinstance(n, (ast.Global, ast.Nonlocal)) and name in n.names for n in ast.walk(scope)):
        return set()
    reads = {n for n in ast.walk(scope) if isinstance(n, ast.Name) and n.id == name and isinstance(n.ctx, ast.Load)}
    members = set()
    for call in function_body(body):
        if not isinstance(call, ast.Call):
            continue
        if isinstance(call.func, ast.Attribute) and call.func.value in reads:
            reads.remove(call.func.value)
            members.add(call.func.attr)
        if isinstance(handle, ast.arg) or not isinstance(call.func, ast.Name):
            continue
        for arg in call.args:
            if arg not in reads or rebound(scope, call.func.id):
                continue
            target = parameter_use(binding(bindings, path, call.func.id), call, arg)
            if not target:
                continue
            module, fn, param = target
            if fn not in candidates.get(module, ()):
                continue
            formal = next(a for a in fn.args.posonlyargs + fn.args.args if a.arg == param)
            forwarded = managed_dispatch(fn, fn, formal, module, bindings, candidates)
            if forwarded:
                members.update(forwarded)
                reads.remove(arg)
    return set() if reads else members


def managed_calls(bindings, candidates, direct):
    for path, nodes in candidates.items():
        for fn in nodes:
            if not isinstance(fn, ast.FunctionDef):
                continue
            for block in function_body(fn):
                if not isinstance(block, ast.With) or len(block.items) != 1:
                    continue
                item = block.items[0]
                value, handle = item.context_expr, item.optional_vars
                if not (isinstance(value, ast.Call) and isinstance(value.func, ast.Name)
                        and isinstance(handle, ast.Name) and not rebound(fn, value.func.id)):
                    continue
                target = binding(bindings, path, value.func.id)
                if target and target[1] in candidates.get(target[0], ()) and identity_methods(target[1]):
                    members = managed_dispatch(fn, block, handle, path, bindings, candidates)
                    direct.setdefault(target[1], set()).update(members)


def resource_managers(tree, modules, private):
    # Lifecycle ownership is independent of the spelling of the class. A
    # private manager must acquire and release the same temporary resource.
    if not clean_module(tree, "tempfile") or any(p.stem == "tempfile" for p in modules):
        return
    for cls in tree.body:
        if not isinstance(cls, ast.ClassDef) or cls.lineno not in private:
            continue
        methods = identity_methods(cls)
        if not methods:
            continue
        acquire, release = methods["__enter__"], methods["__exit__"]
        owned = {dotted(n.targets[0]) for n in acquire.body if isinstance(n, ast.Assign)
                 and len(n.targets) == 1 and isinstance(n.value, ast.Call)
                 and dotted(n.value.func) == "tempfile.TemporaryDirectory"}
        if not any(isinstance(n, ast.Expr) and isinstance(n.value, ast.Call) and
                   dotted(n.value.func) in {name + ".cleanup" for name in owned if name.startswith("self.")}
                   for n in release.body):
            continue
        # Reject even one bare constructor or reference outside a with
        # statement, including references through a local import alias.
        if cls.name.endswith("Policy") and exclusively_managed(cls.name, modules):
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


def statement_is(node, source):
    # Compare parsed statements so literals retain their exact bytes while
    # harmless formatting, source locations and quoting do not affect proof.
    expected, = ast.parse(source).body
    return ast.dump(node) == ast.dump(expected)


def statements_in(owner, sources):
    candidates = {ast.dump(node) for node in ast.walk(owner) if isinstance(node, (ast.Assign, ast.Expr))}
    return all(ast.dump(ast.parse(source).body[0]) in candidates for source in sources)


def privacy_manifest(modules, internal, base):
    # The hook installer's snapshot is only a list of local policy filenames.
    # Require both ends, including the path validation before files are read.
    scripts = [base / name for name in ("check_repository_privacy.py", "install_repository_privacy_hooks.py")]
    owners = []
    for path, name in zip(scripts, ("run", "install")):
        tree = modules.get(path)
        if tree is None or not clean_module(tree, "json"):
            return
        matches = [fn for fn in tree.body if isinstance(fn, ast.FunctionDef) and fn.name == name
                   and fn.lineno in internal.get(path, ())]
        if len(matches) != 1:
            return
        owners.append(matches[0])
    reader, writer = owners
    if not statements_in(writer, [
        "baseline = policies(root, entries(root))", "staged = Path(staging) / 'guard'",
        "destination = staged / 'baseline' / name", "destination.write_bytes(value)",
        r"(staged / 'baseline/manifest.json').write_text(json.dumps(sorted(baseline)) + '\n')",
    ]):
        return
    for node in ast.walk(reader):
        if not isinstance(node, ast.If) or len(node.body) < 4 or dotted(node.test) != "args.baseline_root":
            continue
        if all(statement_is(child, code) for child, code in zip(node.body, (
            "baseline = Path(args.baseline_root)",
            "names = json.loads((baseline / 'manifest.json').read_text())",
            "if not isinstance(names, list) or not all(isinstance(name, str) for name in names):\n"
            "    raise PrivacyError(Reason.INVALID_POLICY)",
            "baseline_files = {safe_path(name): (baseline / safe_path(name)).read_bytes() for name in names}",
        ))):
            return node.body[1], writer


def privacy_observations(path, tree, owners):
    # A bounded stderr list with sanitized CI paths and Git's quoted
    # export-ignore patterns have no product message or response sink.
    for fn in owners:
        if (path.name == "check_repository_privacy.py" and fn.name == "run"
                and all(clean_module(tree, module) for module in ("sys", "os", "hashlib"))
                and not rebound(tree, "print")):
            for loop in ast.walk(fn):
                if not isinstance(loop, ast.For) or len(loop.body) != 2:
                    continue
                if statement_is(loop, (
                    "for origin, name in excluded[:100]:\n"
                    "    if os.environ.get('GITHUB_ACTIONS') == 'true':\n"
                    "        entry = {'source': origin, 'path_sha256': hashlib.sha256(name.encode()).hexdigest()}\n"
                    "    else:\n"
                    "        entry = {'source': origin, 'path': name}\n"
                    "    print(json.dumps(entry, ensure_ascii=True), file=sys.stderr)"
                )):
                    yield loop.body[1]
        if path.name == "update_archive_exclusions.py" and fn.name == "archive_rules" and statements_in(fn, [
            "attribute = '-export-ignore' if unignore else 'export-ignore'",
            "descendants = pattern + '/**' if '/' in pattern else '**/' + pattern + '/**'",
        ]):
            for loop in ast.walk(fn):
                if isinstance(loop, ast.For) and statement_is(loop,
                        "for candidate in dict.fromkeys((pattern, descendants)):\n"
                        "    result.append(json.dumps(candidate, ensure_ascii=False) + ' ' + attribute)"):
                    yield loop.body[0]


def command_metadata(path, modules, internal, tests, source):
    tree = modules[path]
    if path.parent.as_posix() != "scripts" or not clean_module(tree, "json"):
        return
    if any(p.stem in {"sys", "json"} or {"sys", "json"}.intersection(p.parts) for p in modules):
        return
    owners = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.lineno in internal.get(path, ())]
    matched = list(privacy_observations(path, tree, owners))
    if path.name in {"install_repository_privacy_hooks.py", "check_repository_privacy.py"}:
        pair = privacy_manifest(modules, internal, path.parent)
        if pair and pair[1] in owners:
            matched.extend(n for n in ast.walk(pair[1]) if isinstance(n, ast.Expr) and statement_is(
                n, r"(staged / 'baseline/manifest.json').write_text(json.dumps(sorted(baseline)) + '\n')"))
        elif pair:
            matched.append(pair[0])
    # This manual benchmark exchanges test counters with its private child
    # process. Bind the full lane/field validators and its isolated test.
    suite = path.parent / "privacy/tests/test_benchmark_output.py"
    if (path.name == "benchmark_sd_jwt_queue.py" and tests.get(suite)
            and hashlib.sha256(source.encode()).hexdigest() ==
            "6a73b9b2ae7c9f529c473675779d2b863a94a93988f327d5cc140faa72d205cb"):
        operations = {"read_record": "record = json.loads(payload, object_pairs_hook=_unique_members)",
                      "run": "print(json.dumps(result, separators=(',', ':')), flush=True)",
                      "main": "json.dump(report, output, indent=2)"}
        for fn in owners:
            if fn.name in operations:
                matched.extend(n for n in ast.walk(fn) if isinstance(n, (ast.Expr, ast.Assign))
                               and statement_is(n, operations[fn.name]))
    for node in matched:
        for call in ast.walk(node):
            if isinstance(call, ast.Call) and dotted(call.func) in {"json.dumps", "json.dump", "json.loads"}:
                yield call.func.end_lineno, call.func.end_col_offset - len(call.func.attr)
