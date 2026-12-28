# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Prove exact delegation from a private command to a regenerated reader."""

import ast

from protobuf_python_calls import function_body, module_nodes, parameter_use, rebound
from protobuf_python_commands import dotted, statement_is
from protobuf_python_errors import stable_fixture_binding
from protobuf_python_process import standard_request


def field_protocol(source, record, fn):
    if getattr(record, "type_params", ()):
        return None
    for module, name in (("typing", "Protocol"), ("dataclasses", "dataclass")):
        imports = [item for stmt in source.body if isinstance(stmt, ast.ImportFrom)
                   and stmt.module == module and not stmt.level for item in stmt.names
                   if item.name == name and not item.asname]
        if len(imports) != 1 or rebound(source, name, original=imports[0]):
            return None
    if (record.bases or record.keywords or len(record.decorator_list) != 1 or not statement_is(
            ast.Expr(value=record.decorator_list[0]), "dataclass(frozen=True, repr=False)")):
        return None
    fields = [n for n in record.body if isinstance(n, ast.AnnAssign) and dotted(n.target) == fn.name]
    if len(fields) != 1 or fields[0].value is not None or not isinstance(fields[0].annotation, ast.Name):
        return None
    name = fields[0].annotation.id
    protocol = next((n for n in source.body if isinstance(n, ast.ClassDef) and n.name == name), None)
    return protocol if protocol and not rebound(source, name, original=protocol) else None


def callback_signature(tree, source, record, fn):
    # A generated frozen field can bind a callable, but only its declared
    # protocol supplies the method signature. Compare arguments by position,
    # including keyword names, and reject missing or shadowed annotations.
    protocol = field_protocol(source, record, fn)
    if not protocol:
        return False
    name = protocol.name
    args = fn.args.args
    if ([dotted(arg.annotation) for arg in args] != ["bytes", "str"] or dotted(fn.returns) != "Any"
            or any(rebound(tree, key) for key in ("bytes", "str"))):
        return False
    imports = [a for n in tree.body if isinstance(n, ast.ImportFrom) and not n.level and n.module == "typing"
               for a in n.names if a.name == "Any" and not a.asname]
    if len(imports) != 1 or rebound(tree, "Any", original=imports[0]):
        return False
    signature = f"class {name}(Protocol):\n    def __call__(self, {args[0].arg}: bytes, {args[1].arg}: str) -> Any: ..."
    return statement_is(protocol, signature)


def consumes_field(modules, target, call, argument, record, field):
    # Follow the same positional argument into the sibling. Merely creating
    # a generated dependency object would not prove who receives the callback.
    parameter = parameter_use(target, call, argument)
    if not parameter:
        return False
    path, consumer, name = parameter
    formal = next((a for a in consumer.args.args if a.arg == name), None)
    if not formal or reader_binding(modules[path], formal.annotation, modules, {record[0]}, ast.ClassDef,
                                    record=True) != record:
        return False
    fields = {n.target.id for n in record[1].body
              if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name)}
    body = set(function_body(consumer))
    parents = {child: n for n in ast.walk(consumer) for child in ast.iter_child_nodes(n)}
    found = False
    for ref, attr in parents.items():
        if not isinstance(ref, ast.Name) or ref.id != name:
            continue
        if (ref not in body or not isinstance(attr, ast.Attribute) or attr.attr not in fields
                or not isinstance(attr.ctx, ast.Load)):
            return False
        if attr.attr == field:
            use = parents[attr]
            if not (isinstance(use, ast.Call) and use.func is attr and len(use.args) == 2 and not use.keywords):
                return False
            found = True
    return found


def reader_callback(tree, fn, private, modules, siblings, internal):
    # Only a single keyword assignment to a verified generated constructor
    # may accompany ordinary direct calls. An alias or return is an escape.
    nodes = module_nodes(tree)
    parents = {child: n for n in nodes for child in ast.iter_child_nodes(n)}
    uses = {node for node in nodes if isinstance(node, ast.Name) and node.id == fn.name}
    uses.difference_update(node.func for node in nodes if isinstance(node, ast.Call))
    if len(uses) != 1:
        return False
    keyword = parents[next(iter(uses))]
    if not isinstance(keyword, ast.keyword) or keyword.arg != fn.name:
        return False
    call = parents[keyword]
    if (not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name) or call.args
            or any(k.arg is None for k in call.keywords) or not isinstance(parents[call], ast.Call)
            or call not in parents[call].args):
        return False
    if not any(isinstance(n, ast.FunctionDef) and n.lineno in private
               and call in function_body(n) for n in tree.body):
        return False
    record = reader_binding(tree, call.func, modules, siblings, ast.ClassDef, record=True)
    if not record or not callback_signature(tree, modules[record[0]], record[1], fn):
        return False
    peer = parents[call]
    local = {p for p in internal if p.parent == record[0].parent and modules[p] is not tree}
    target = reader_binding(tree, peer.func, modules, local, ast.FunctionDef)
    return bool(target and target[1].lineno in internal[target[0]]
                and consumes_field(modules, target, peer, call, record, fn.name))


def reader_binding(tree, symbol, modules, generated, expected, *, record=False):
    # Resolve a direct sibling, never a package re-export, dynamic lookup
    # or a lookalike module elsewhere in the source tree.
    reference = symbol.value if isinstance(symbol, ast.Attribute) else symbol
    if not isinstance(reference, ast.Name):
        return None
    for stmt in tree.body:
        if not isinstance(stmt, (ast.Import, ast.ImportFrom)):
            continue
        for item in stmt.names:
            if (item.asname or item.name) != reference.id or rebound(tree, reference.id, original=item):
                continue
            if isinstance(stmt, ast.ImportFrom) and not stmt.level and isinstance(symbol, ast.Name):
                key, name = stmt.module, item.name
            elif isinstance(stmt, ast.Import) and isinstance(symbol, ast.Attribute):
                key, name = item.name, symbol.attr
                # Reject aliasing the module object or replacing its members.
                attrs = {n.value for n in module_nodes(tree) if isinstance(n, ast.Attribute)
                         and isinstance(n.ctx, ast.Load)}
                if any(isinstance(n, ast.Name) and n.id == reference.id and n not in attrs
                       for n in module_nodes(tree)):
                    return None
            else:
                return None
            if not stable_fixture_binding(tree, reference.id, item):
                return None
            if any(isinstance(n, ast.Import) and n is not stmt and any(a.name == key for a in n.names)
                   for n in module_nodes(tree)):
                return None
            roots = [p for p in modules if p.stem == key]
            if len(roots) != 1 or roots[0] not in generated:
                return None
            root = roots[0]
            if root.with_suffix("") / "__init__.py" in modules:
                return None
            source = modules[root]
            for node in source.body:
                if (isinstance(node, expected) and node.name == name and (record or not node.decorator_list)
                        and not rebound(source, name, original=node)):
                    return root, node
    return None


def translates_failure(tree, handler, argument, modules, generated, root):
    caught = reader_binding(tree, handler.type, modules, generated, ast.ClassDef)
    if not caught or caught[0] != root or len(handler.body) != 1:
        return False
    stmt = handler.body[0]
    if not isinstance(stmt, ast.Raise) or not isinstance(stmt.exc, ast.Call):
        return False
    call = stmt.exc
    if (not isinstance(call.func, ast.Name) or len(call.args) != 1 or call.keywords
            or not any(isinstance(node, ast.ClassDef) and node.name == call.func.id
                       and [dotted(base) for base in node.bases] == ["Exception"] and not node.decorator_list
                       and not rebound(tree, node.name, original=node) for node in tree.body)):
        return False
    if handler.name:
        if not isinstance(stmt.cause, ast.Name) or stmt.cause.id != handler.name:
            return False
    elif not isinstance(stmt.cause, ast.Constant) or stmt.cause.value is not None:
        return False
    diagnostic = call.args[0]
    if isinstance(diagnostic, ast.Constant):
        return isinstance(diagnostic.value, str)
    if not argument or argument == handler.name:
        return False
    if isinstance(diagnostic, ast.Name):
        return diagnostic.id == argument
    if not isinstance(diagnostic, ast.JoinedStr) or len(diagnostic.values) != 2:
        return False
    prefix, suffix = diagnostic.values
    return (isinstance(prefix, ast.FormattedValue) and dotted(prefix.value) == argument
            and prefix.conversion == -1 and prefix.format_spec is None
            and isinstance(suffix, ast.Constant) and isinstance(suffix.value, str))


def delegated_readers(path, modules, generated, internal):
    # The name decode_json may refer to a private error adapter. Only the
    # function token gets codec evidence. API ownership is independent.
    private = internal.get(path)
    if not private or not generated or any(p.stem in {"typing", "dataclasses"} for p in modules):
        return
    tree = modules[path]
    siblings = {p for p in generated if p.parent == path.parent}
    if not siblings or any(p / "__init__.py" in modules for p in path.parents):
        return
    if any(isinstance(n, ast.Attribute) and dotted(n) in {"sys.path", "sys.modules"}
           or isinstance(n, ast.Call) and dotted(n.func).split(".")[-1] in {"__import__", "import_module"}
           for n in module_nodes(tree)):
        return
    for fn in tree.body:
        if not (isinstance(fn, ast.FunctionDef) and fn.name == "decode_json" and not getattr(fn, "type_params", ())
                and not fn.decorator_list and len(fn.body) == 1 and isinstance(fn.body[0], ast.Try)):
            continue
        args, block = fn.args, fn.body[0]
        if (args.posonlyargs or args.kwonlyargs or args.defaults or args.vararg or args.kwarg
                or [dotted(a.annotation) for a in args.args] not in (["bytes"], ["bytes", "str"])
                or rebound(tree, fn.name, original=fn) or block.orelse or block.finalbody
                or not block.handlers or len(block.body) != 1 or not isinstance(block.body[0], ast.Return)):
            continue
        call = block.body[0].value
        if (not isinstance(call, ast.Call) or call.keywords or len(call.args) != 1
                or not isinstance(call.args[0], ast.Name) or call.args[0].id != args.args[0].arg):
            continue
        target = reader_binding(tree, call.func, modules, siblings, ast.FunctionDef)
        if not target:
            continue
        root, reader = target
        params = reader.args
        if (params.posonlyargs or params.kwonlyargs or params.defaults or params.vararg or params.kwarg
                or len(params.args) != 1 or dotted(params.args[0].annotation) != "bytes"):
            continue
        argument = args.args[1].arg if len(args.args) == 2 else None
        if not all(translates_failure(tree, h, argument, modules, siblings, root) for h in block.handlers):
            continue
        if fn.lineno in private:
            yield fn, False
        elif reader_callback(tree, fn, private, modules, siblings, internal):
            yield fn, True


def request_protocol(tree, source, record, fn):
    # Transport ownership covers only the function declaration. Any codec
    # in its implementation still needs independent generation evidence.
    if (not standard_request(tree) or not standard_request(source)
            or any(rebound(scope, name) for scope in (tree, source)
                   for name in ("bool", "bytes", "str", "int", "frozenset"))):
        return None
    protocol = field_protocol(source, record, fn)
    if not protocol:
        return None
    name = protocol.name
    params = fn.args.args
    if len(params) != 4 or len({a.arg for a in params} | {"self"}) != 5:
        return None
    first, second, third, last = (p.arg for p in params)
    signature = (f"{first}: urllib.request.Request, {second}: bool, {third}: str, "
                 f"{last}: frozenset[int] = frozenset()")
    expected = ast.parse(f"def callback({signature}) -> bytes | None: ...").body[0]
    if ast.dump(fn.args) != ast.dump(expected.args) or not fn.returns or ast.dump(fn.returns) != ast.dump(expected.returns):
        return None
    if statement_is(protocol, f"class {name}(Protocol):\n    def __call__(self, {signature}) -> bytes | None: ..."):
        return protocol


def transport_use(modules, internal, target, call, argument, contract, field=None):
    # One direct call or one further same-module handoff with an identical
    # generated parameter type. Reject a stored, returned or indirect use.
    parameter = parameter_use(target, call, argument)
    if not parameter or call.keywords or len(call.args) != len(target[1].args.args):
        return False
    path, fn, name = parameter
    if fn.lineno not in internal.get(path, ()) or fn.args.posonlyargs or fn.args.vararg or fn.args.kwonlyargs:
        return False
    formal = next((a for a in fn.args.args if a.arg == name), None)
    source = modules[path]
    root, record, protocol = contract
    expected = record if field else protocol
    if (not formal or rebound(fn, name, original=formal)
            or reader_binding(source, formal.annotation, modules, {root}, ast.ClassDef, record=True) != (root, expected)):
        return False
    parents = {child: n for n in ast.walk(fn) for child in ast.iter_child_nodes(n)}
    members = {dotted(n.target) for n in record.body if isinstance(n, ast.AnnAssign)}
    body = set(function_body(fn))
    invoked = False
    for ref in parents:
        if not isinstance(ref, ast.Name) or ref.id != name:
            continue
        if ref not in body or not isinstance(ref.ctx, ast.Load):
            return False
        value = ref
        if field:
            value = parents[ref]
            if not isinstance(value, ast.Attribute) or value.attr not in members or not isinstance(value.ctx, ast.Load):
                return False
            if value.attr != field:
                continue
        use = parents[value]
        if not isinstance(use, ast.Call) or use.keywords or any(isinstance(a, ast.Starred) for a in use.args):
            return False
        if use.func is value and len(use.args) in {3, 4}:
            invoked = True
            continue
        if not field or not isinstance(use.func, ast.Name) or value not in use.args:
            return False
        helper = next((n for n in source.body if isinstance(n, ast.FunctionDef) and n.name == use.func.id), None)
        if (not helper or rebound(source, helper.name, original=helper)
                or not transport_use(modules, internal, (path, helper), use, value, contract)):
            return False
    return invoked


def transport_callbacks(path, modules, generated, internal):
    private = internal.get(path)
    siblings = {p for p in generated if p.parent == path.parent}
    if (not private or not siblings or any(p / "__init__.py" in modules for p in path.parents)
            or any(p.stem in {"urllib", "typing", "dataclasses"} or "urllib" in p.parts for p in modules)):
        return
    tree = modules[path]
    parents = {child: n for n in module_nodes(tree) for child in ast.iter_child_nodes(n)}
    local = {p for p in internal if p.parent == path.parent and p != path}
    callers = {n for fn in tree.body if isinstance(fn, ast.FunctionDef) and fn.lineno in private
               for n in function_body(fn) if isinstance(n, ast.Call)}
    for fn in tree.body:
        if (not isinstance(fn, ast.FunctionDef) or fn.lineno in private or fn.decorator_list
                or getattr(fn, "type_params", ()) or len(fn.args.args) != 4 or rebound(tree, fn.name, original=fn)):
            continue
        refs = [n for n in parents if isinstance(n, ast.Name) and n.id == fn.name
                and not (isinstance(parents[n], ast.Call) and parents[n].func is n)]
        assignments = [parents[n] for n in refs if isinstance(parents[n], ast.keyword) and parents[n].arg == fn.name]
        if len(assignments) != 1:
            continue
        constructor = parents[assignments[0]]
        if (constructor not in callers or constructor.args or any(k.arg is None for k in constructor.keywords)
                or len({k.arg for k in constructor.keywords}) != len(constructor.keywords)):
            continue
        record = reader_binding(tree, constructor.func, modules, siblings, ast.ClassDef, record=True)
        if not record:
            continue
        protocol = request_protocol(tree, modules[record[0]], record[1], fn)
        if not protocol:
            continue
        contract = (*record, protocol)
        for ref in refs:
            field = fn.name if ref is assignments[0].value else None
            argument = constructor if field else ref
            call = parents[argument]
            if call not in callers or argument not in call.args:
                break
            target = reader_binding(tree, call.func, modules, local, ast.FunctionDef)
            if not target or not transport_use(modules, internal, target, call, argument, contract, field):
                break
        else:
            yield fn.lineno


# This is the entire executable path witnessed by the installed wheel. Match
# statements rather than substrings: the guards must dominate the sole call,
# and no other write, escape or return can intervene on either side of it.
_PARSE = '''def parse(self, did_url: str, context: RequestContext | None = None) -> DidParseResult:
    if not isinstance(did_url, str) or not 0 < len(did_url) <= MAX_IDENTIFIER_BYTES or not did_url.isascii():
        raise ReallyMeError(ErrorCode.INVALID_INPUT)
    parsed = self._operations.execute("did_parse", identity_pb2.DidParseRequest(did_url=did_url),
                                      identity_pb2.DidParseResult, context)
    if not _parse_result_matches_did_url(parsed, did_url):
        raise ReallyMeError(ErrorCode.PROVIDER_FAILURE)
    return parsed
'''


def parse_bindings(tree):
    imports = {
        "reallyme_identity._generated.reallyme.identity.v1": {"identity_pb2"},
        "reallyme_identity.operations": {"RequestContext", "Operations"},
        "reallyme_identity.errors": {"ErrorCode", "ReallyMeError"},
    }
    for stmt in tree.body:
        if isinstance(stmt, ast.ImportFrom) and not stmt.level and stmt.module in imports:
            for item in stmt.names:
                if not item.asname and stable_fixture_binding(tree, item.name, item):
                    imports[stmt.module].discard(item.name)
    aliases = [s for s in tree.body if isinstance(s, ast.Assign)
               and statement_is(s, "DidParseResult = identity_pb2.DidParseResult")]
    validators = [s for s in tree.body if isinstance(s, ast.FunctionDef) and s.name == "_parse_result_matches_did_url"]
    if len(validators) != 1 or validators[0].decorator_list or rebound(tree, validators[0].name, original=validators[0]):
        return False
    limits = [s for s in tree.body if isinstance(s, ast.AnnAssign)
              and statement_is(s, "MAX_IDENTIFIER_BYTES: Final = 4096")]
    if len(limits) != 1 or rebound(tree, "MAX_IDENTIFIER_BYTES", original=limits[0].target):
        return False
    return (not any(imports.values()) and len(aliases) == 1
            and stable_fixture_binding(tree, "DidParseResult", aliases[0].targets[0])
            and not any(rebound(tree, key) for key in ("isinstance", "len", "str")))


def operations_receiver(tree, owner):
    constructors = [s for s in owner.body if isinstance(s, ast.FunctionDef) and s.name == "__init__"]
    if len(constructors) != 1 or not statement_is(constructors[0], """def __init__(
        self, operations: Operations, executor: NativeExecutor | None = None) -> None:
    self._operations = operations
    self._executor = executor
"""):
        return False
    write = constructors[0].body[0].targets[0]
    for node in module_nodes(tree):
        if isinstance(node, ast.Attribute) and node is not write and not isinstance(node.ctx, ast.Load):
            if node.attr in {"_operations", "execute", "parse", "DidParseRequest", "DidParseResult"}:
                return False
    return all(not rebound(tree, name) for name in ("__getattribute__", "__getattr__", "__setattr__"))


def parse_dispatch(path, tree):
    if str(path) != "packages/python/src/reallyme_identity/dids.py":
        return None
    classes = [s for s in tree.body if isinstance(s, ast.ClassDef) and s.name == "Dids"]
    if len(classes) != 1 or not parse_bindings(tree):
        return None
    owner, = classes
    if owner.decorator_list or owner.bases or owner.keywords or getattr(owner, "type_params", ()):
        return None
    if rebound(tree, owner.name, original=owner) or not operations_receiver(tree, owner):
        return None
    methods = [s for s in owner.body if isinstance(s, ast.FunctionDef) and s.name == "parse"]
    if len(methods) != 1 or rebound(tree, "parse", original=methods[0]):
        return None
    if statement_is(methods[0], _PARSE):
        return methods[0].lineno
    return None
