# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Resolve private calls in the reviewed SDK qualification programs."""

import ast
import hashlib
import json
from collections import Counter
from pathlib import PurePosixPath

from protobuf_python_calls import function_body, module_nodes, rebound
from protobuf_python_process import entry
from protobuf_python_commands import dotted
from protobuf_python_tools import reflective_access

# The installed graph pins both package exclusions and the scripts, tests,
# workflows and build files. Follow only actual calls from those programs.
# In particular, selection records and the published BOM and its readers
# and writers still need separate contract evidence.
ROOT = PurePosixPath("scripts/conformance")
RUNNER = "run_eudi_rust_tests"
BOM = "build_identity_candidate_bom"
INSTALLED = "test_installed_rust"
HELPERS = {
    RUNNER: {"fail", "is_safe_identifier", "nextest_arguments", "verify_inventory",
             "obtain_inventory", "execute_tests", "parse_arguments", "main"},
    BOM: {"fail", "exact_fields", "validate_string_list", "validate_release_id",
          "validate_selection", "main"},
    INSTALLED: {"patches", "build_archives", "run_consumer", "main"},
}


# A collected test can construct a fixture without ever invoking some of
# its callbacks. These are the qualified calls observed in the wheel run.
# The source graph, collection and declaration line digest must also match.
OBSERVED_METHODS = {
    "test_dids_create": {"CreateOperations.execute"},
    "test_dids_ebsi": {"DidEbsiOperations.execute"},
    "test_dids_web": {"DidWebOperations.execute", "_PublishingProvider.invoke",
                      "_PublishingProvider.environment", "_Network.invoke"},
    "test_eudi": {"_Executor.execute"},
    "test_capabilities": {"CapabilityExecutor.execute"},
    "test_credential_update": {"_ReplacementProvider.invoke"},
    "test_did_service_update": {"_Transition.invoke", "_Transition.client"},
    "test_dids_deactivate": {"_WebProvider.invoke"},
    "test_did_key_inputs": {"_DispatchProbe.execute"},
    "test_dids_parse": {"_ParseExecutor.execute"},
    "test_dids_resolve": {"ResolveOperations.execute"},
    "test_dids_selected_rotation": {"_RotationProvider.invoke", "_RotationProvider.environment"},
    "test_dids_validate_result": {"_ValidationExecutor.execute"},
    "test_issuer_status": {"IssuerStatusFixture.run", "IssuerStatusFixture.invoke"},
    "test_messaging_pre_key_transitions": {"_SignedTransitions.invoke"},
    "test_opened_wallet": {"_Host.check_current", "_Host.bind_opened_wallet", "_Host.wallet"},
    "test_presentation_record": {"ApprovalFixture.approve_presentation", "ApprovalFixture.trusted_now_unix"},
    "test_sdk": {"_CredentialSigningProvider.invoke"},
    "test_verifier": {"_ValidationResultExecutor.execute"},
    "test_wallet_creation": {"_Host.wallet"},
    "test_wallet_credential_request": {"SubmissionFixture.record_credential_request", "SubmissionFixture.submit_credential_request", "PollingFixture.poll_credential_request",
        "WalletSubmissionPipe.record_credential_request", "WalletSubmissionPipe.submit_credential_request",
        "WalletSubmissionPipe.poll_credential_request", "WalletSubmissionPipe.close"},
}


def unique_entry(tree, command):
    guards = [node for node in tree.body if entry(node)]
    return (not rebound(tree, "__name__") and len(guards) == 1 and guards[0] is tree.body[-1]
            and len(guards[0].body) == 1
            and ast.dump(guards[0].body[0]) == ast.dump(ast.parse(command).body[0]))


def tested_command(path, modules, users):
    if path.stem == INSTALLED:
        return not users[path.stem]
    sibling = path.with_name("test_" + path.name)
    test = modules.get(sibling)
    if (not test or users[path.stem] != {sibling} or users[sibling.stem]
            or not unique_entry(test, "unittest.main()") or reflective_access(test)):
        return False
    # The BOM suite only invokes a child process. The nextest suite loads
    # the module by path. Only its TestCase methods may inspect that module.
    if path.stem == BOM:
        return any(isinstance(call, ast.Call) and ast.unparse(call.func) == "subprocess.run"
                   and call.args and isinstance(call.args[0], ast.List)
                   and [ast.unparse(arg) for arg in call.args[0].elts[:2]] == ["sys.executable", "str(SCRIPT)"]
                   for call in module_nodes(test))
    suite = [node for node in test.body if isinstance(node, ast.ClassDef)
             and [ast.unparse(base) for base in node.bases] == ["unittest.TestCase"]]
    if len(suite) != 1:
        return False
    reads = {node for node in module_nodes(test) if isinstance(node, ast.Name)
             and node.id == "RUNNER" and isinstance(node.ctx, ast.Load)}
    # The module object and its functions must not escape through the
    # verifier itself. Exceptions and constants are data, not callees.
    calls = {call.func for call in ast.walk(suite[0]) if isinstance(call, ast.Call)}
    members = {node.value for node in ast.walk(suite[0]) if isinstance(node, ast.Attribute)
               and isinstance(node.ctx, ast.Load)
               and (node.attr in {"EXPECTED_SCHEMA", "RunnerError", "RunnerErrorReason"}
                    or node in calls and node.attr in {"nextest_arguments", "parse_selection", "verify_inventory"})}
    return bool(reads) and reads <= members


def reflective_command(tree, stem):
    if stem != BOM:
        return reflective_access(tree)
    # The reviewed selection reader checks file identity before and after
    # reading. These attribute reads target os and stat results only.
    # Do not extend this evidence to the reader or to another dynamic call.
    selection = [fn for fn in tree.body if isinstance(fn, ast.FunctionDef) and fn.name == "load_selection"]
    if len(selection) != 1 or rebound(tree, "getattr"):
        return True
    reads = [call for call in ast.walk(selection[0])
             if isinstance(call, ast.Call) and dotted(call.func) == "getattr"]
    if Counter(ast.unparse(call) for call in reads) != {
        "getattr(os, 'O_NOFOLLOW', 0)": 1, "getattr(before, field)": 3,
        "getattr(opened, field)": 1, "getattr(after_open, field)": 1, "getattr(after_path, field)": 1,
    }:
        return True
    return reflective_access(tree, verified={call.func for call in reads})


def local_programs(modules, users, references, reachable):
    if users["*"] or any(parent / "__init__.py" in modules for parent in (ROOT, *ROOT.parents)):
        return {}
    evidence = {}
    for stem, helpers in HELPERS.items():
        path = ROOT / (stem + ".py")
        tree = modules.get(path)
        command = "main()" if stem == INSTALLED else "raise SystemExit(main())"
        if (not tree or not unique_entry(tree, command) or not tested_command(path, modules, users)
                or reflective_command(tree, stem) or rebound(tree, "SystemExit") or rebound(tree, "__all__")):
            continue
        definitions = references(tree)
        program = reachable([tree.body[-1]], definitions)
        # Walking the entire definition would count a dormant nested
        # callback or a decorator as a call by the program.
        calls = {node.func for owner in program
                 if owner is tree.body[-1] or isinstance(owner, ast.FunctionDef)
                 for node in function_body(owner) if isinstance(node, ast.Call)}
        for name in helpers:
            fn = definitions.get(name)
            if (not isinstance(fn, ast.FunctionDef) or fn not in program or fn.decorator_list
                    or rebound(tree, name, original=fn)):
                continue
            reads = {node for node in module_nodes(tree) if isinstance(node, ast.Name) and node.id == name}
            if reads and reads <= calls:
                evidence.setdefault(path, set()).add(fn.lineno)
    return evidence


# Reflection in a fixture normally makes the owner ambiguous. These collected
# comparisons read generated public records or dispatch the tested SDK API.
# Besides the installed source graph, require each exact expression at the
# original test and reject other reflective reads anywhere in its module.
TEST_READS = {
    "test_dids_create": {"test_native_profile_and_request_defaults": ["getattr(dids, record.__name__)"]},
    "test_dids_ebsi": {
        "test_document_views_preserve_public_construction_and_reflection": ["getattr(dids, record.__name__)"],
    },
    "test_dids_web": {
        "test_python_did_web_lifecycle_uses_canonical_wire_fields": ["getattr(value, 'did_web', DID)"],
    },
    "test_eudi": {
        "test_eudi_exposes_every_pid_validation_operation": [
            "getattr(eudi, method)", "getattr(request, operation)", "getattr(result, operation)",
        ],
        "test_eudi_preserves_typed_rejection_for_every_pid_validator": [
            "getattr(Eudi(Operations(executor)), method)", "getattr(request, operation)",
        ],
    },
}


def private_suite(path, tree, sites):
    expected = TEST_READS.get(path.stem)
    if not expected:
        return not reflective_access(tree)
    if rebound(tree, "getattr"):
        return False
    seen = set()
    verified = set()
    for fn in tree.body:
        if not isinstance(fn, ast.FunctionDef) or fn.name not in expected:
            continue
        if fn.lineno not in sites or fn.name in seen:
            return False
        reads = [n for n in ast.walk(fn) if isinstance(n, ast.Call)
                 and isinstance(n.func, ast.Name) and n.func.id == "getattr"]
        if Counter(ast.unparse(n) for n in reads) != Counter(expected[fn.name]):
            return False
        seen.add(fn.name)
        verified.update(n.func for n in reads)
    return seen == expected.keys() and not reflective_access(tree, verified=verified)


def exercise_helpers(modules, users, collected, references, reachable, *, signed=False):
    """Limit the reviewed wheel job to helpers used by collected test cases.

    The package proof excludes the entire tests directory from the wheel.
    Do not infer an exemption from the filename, or ignore codecs, classes
    in application code, or consumers outside these test modules.
    """
    evidence = {}
    if users["*"]:
        return evidence
    for path, sites in collected.items():
        tree = modules[path]
        if (users[path.stem] or not private_suite(path, tree, sites) or rebound(tree, "__all__")
                or str(path.parent) != "packages/python/tests"):
            continue
        roots = {fn for fn in tree.body if isinstance(fn, ast.FunctionDef)
                 and fn.lineno in sites and fn.name.startswith("test_")}
        defs = references(tree)
        local = reachable(roots, defs)
        for fn in tree.body:
            if not isinstance(fn, (ast.ClassDef, ast.FunctionDef)) or fn in roots:
                continue
            if defs.get(fn.name) is not fn or rebound(tree, fn.name, original=fn):
                continue
            if fn.decorator_list:
                continue
            # Collection includes a skipped branch when the signed Wallet
            # provider is unavailable. Neither construction nor callbacks
            # are observed in that case.
            if (path.stem == "test_wallet_credential_request" and fn.name == "WalletSubmissionPipe"
                    and not signed):
                continue
            # A name appearing in an annotation or base list alone is not a
            # call. A separately callable entry must be reachable by name.
            calls = {node.func for parent in local if parent is not fn for node in ast.walk(parent)
                     if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == fn.name}
            if not calls or fn not in local:
                continue
            reads = {node for node in module_nodes(tree) if isinstance(node, ast.Name) and node.id == fn.name}
            typed = {node.returns for node in ast.walk(fn) if isinstance(node, ast.FunctionDef)}
            bases = {base for child in local if isinstance(child, ast.ClassDef) for base in child.bases}
            if not reads <= calls | typed | bases:
                continue
            evidence.setdefault(path, set()).add(fn.lineno)
            if not isinstance(fn, ast.ClassDef):
                continue
            for method in fn.body:
                if not isinstance(method, ast.FunctionDef) or method.decorator_list or method.name.startswith("_"):
                    continue
                if f"{fn.name}.{method.name}" in OBSERVED_METHODS.get(path.stem, ()):
                    evidence[path].add(method.lineno)
    return evidence


def fixed_import(tree, name, module=None):
    if module is None:
        imports = [node for node in tree.body if isinstance(node, ast.Import)]
    else:
        imports = [node for node in tree.body if isinstance(node, ast.ImportFrom)
                   and node.module == module and not node.level]
    found = [alias for node in imports for alias in node.names if alias.name == name and not alias.asname]
    return len(found) == 1 and not rebound(tree, name, original=found[0])


def deployment_fixture(test, sites):
    """The wheel tests run the build file with setup patched, returning only its tag calculator."""
    if reflective_access(test) or rebound(test, "__all__"):
        return None
    if (not all(fixed_import(test, name) for name in ("pytest", "pathlib", "runpy"))
            or not fixed_import(test, "patch", "unittest.mock")
            or rebound(test, "__file__") or rebound(test, "callable")):
        return None
    fixtures = [fn for fn in test.body if isinstance(fn, ast.FunctionDef) and fn.name == "wheel_tag"]
    if len(fixtures) != 1:
        return None
    fixture = fixtures[0]
    if ast.unparse(fixture.args):
        return None
    if [ast.unparse(d) for d in fixture.decorator_list] != ["pytest.fixture(scope='module')"]:
        return None
    if len(fixture.body) != 1 or not isinstance(fixture.body[0], ast.With):
        return None
    body = fixture.body[0]
    if (len(body.items) != 1 or body.items[0].optional_vars is not None
            or ast.unparse(body.items[0].context_expr) != "patch('setuptools.setup')"):
        return None
    if [ast.unparse(n) for n in body.body] != [
        "module = runpy.run_path(str(pathlib.Path(__file__).parents[1] / 'setup.py'))",
        "tag: WheelTag = module['macos_platform_tag']", "assert callable(tag)", "return tag",
    ]:
        return None
    calls = set()
    for test_fn in test.body:
        if not isinstance(test_fn, ast.FunctionDef) or test_fn.lineno not in sites:
            continue
        args = [arg for arg in test_fn.args.args if arg.arg == "wheel_tag"]
        if len(args) == 1 and not test_fn.args.defaults and not rebound(test_fn, "wheel_tag", original=args[0]):
            calls.update(n.func for n in function_body(test_fn) if isinstance(n, ast.Call)
                         and len(n.args) == 2 and not n.keywords and dotted(n.func) == "wheel_tag")
    reads = {node for node in module_nodes(test) if isinstance(node, ast.Name) and node.id == "wheel_tag"}
    return fixture if calls and calls == reads else None


def build_hooks(tree):
    """Bind the setuptools plug-ins and the three private build helpers, never an unrelated declaration."""
    hooks = {"BuildPythonWithNativeEngine": ("build_py", {"run"}),
             "PlatformWheel": ("bdist_wheel", {"finalize_options", "get_tag"})}
    imports = {"setup": "setuptools", "build_py": "setuptools.command.build_py",
               "bdist_wheel": "setuptools.command.bdist_wheel"}
    if not tree.body or reflective_access(tree) or rebound(tree, "__all__"):
        return set()
    if not all(fixed_import(tree, name, module) for name, module in imports.items()):
        return set()
    if ast.unparse(tree.body[-1]) != (
        "setup(cmdclass={'build_py': BuildPythonWithNativeEngine, 'bdist_wheel': PlatformWheel})"
    ):
        return set()
    allowed = set(ast.walk(tree.body[-1]))
    evidence = set()
    # Match the caller, callee and arity. Counting names alone could let
    # a recursive helper replace the call from a registered build hook.
    helpers = {"native_path": 1, "native_filename": 0, "macos_platform_tag": 2}
    expected_edges = Counter([
        ("native_path", "native_filename"),
        ("run", "native_filename"), ("run", "native_path"),
        ("get_tag", "native_path"), ("get_tag", "macos_platform_tag"),
    ])
    calls = Counter()
    for name in hooks.keys() | helpers.keys():
        defs = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.ClassDef)) and n.name == name]
        if len(defs) != 1 or defs[0].decorator_list or rebound(tree, name, original=defs[0]):
            return set()
        node = defs[0]
        evidence.add(node.lineno)
        if name in hooks:
            base, expected = hooks[name]
            if not isinstance(node, ast.ClassDef) or [dotted(b) for b in node.bases] != [base] or node.keywords:
                return set()
            if any(isinstance(m, (ast.AsyncFunctionDef, ast.ClassDef)) for m in node.body):
                return set()
            methods = [m for m in node.body if isinstance(m, ast.FunctionDef)]
            if len(methods) != len(expected) or {m.name for m in methods} != expected:
                return set()
            if any(m.decorator_list or ast.unparse(m.args) != "self" for m in methods):
                return set()
            evidence.update(m.lineno for m in methods)
            allowed.update(node.bases)
        elif isinstance(node, ast.FunctionDef):
            methods = [node]
        else:
            return set()
        for method in methods:
            for call in function_body(method):
                if isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id in helpers:
                    if call.keywords or len(call.args) != helpers[call.func.id] or any(
                            isinstance(arg, ast.Starred) for arg in call.args):
                        return set()
                    calls[method.name, call.func.id] += 1
                    allowed.add(call.func)
    if calls != expected_edges or any(isinstance(n, ast.Name) and n.id in hooks.keys() | helpers.keys() | imports.keys()
                               and n not in allowed for n in module_nodes(tree)):
        return set()
    return evidence


def wheel_hooks(modules, users, collected):
    # This is reached only after verification of the fixed package layout,
    # installed workflow, complete consumer graph and pytest collection.
    build = PurePosixPath("packages/python/setup.py")
    tag = build.parent / "tests/test_wheel_tag.py"
    if (users["*"] or build not in modules or tag not in collected or users[tag.stem]
            or users[build.stem] != {build, tag}):
        return {}
    fixture = deployment_fixture(modules[tag], collected[tag])
    hooks = build_hooks(modules[build])
    if fixture and hooks:
        return {build: hooks, tag: {fixture.lineno}}
    return {}


# The exporters run as two child commands, never as modules of the wheel.
# Account for every direct call edge, including the asynchronous submissions.
# This establishes helper declarations only, not codecs, imports or literals.
WALLET_CALLS = {
    "with_sdk_wallet_fixtures": {"entry": {"run_tests": 1}, "run_tests": {"build_providers": 1},
                                 "build_providers": {}},
    "export_wallet_submission_fixtures": {"entry": {"main": 1}, "main": {"export": 1},
                                           "export": {"fixture": 1}, "fixture": {"turn": 4, "decode": 2},
                                           "turn": {}, "decode": {}},
    "export_wallet_presentation_records": {"entry": {"main": 1}, "main": {"approved_record": 1},
                                            "approved_record": {}},
}


def wallet_helpers(tree, edges):
    functions = (ast.FunctionDef, ast.AsyncFunctionDef)
    nodes = [n for n in tree.body if isinstance(n, functions)]
    definitions = {fn.name: fn for fn in nodes}
    if (not tree.body or len(nodes) != len(definitions) or definitions.keys() != edges.keys() - {"entry"}
            or reflective_access(tree) or rebound(tree, "__all__") or rebound(tree, "__name__")
            or [n for n in tree.body if entry(n)] != [tree.body[-1]]):
        return set()
    coroutines = {"turn", "fixture", "export"} if "export" in definitions else set()
    if {n.name for n in nodes if isinstance(n, ast.AsyncFunctionDef)} != coroutines:
        return set()
    parents = {child: n for n in ast.walk(tree) for child in ast.iter_child_nodes(n)}
    uses = set()
    for name, owner in {**definitions, "entry": tree.body[-1]}.items():
        if name != "entry" and (owner.decorator_list or rebound(tree, name, original=owner)):
            return set()
        calls = {n.func for n in function_body(owner) if isinstance(n, ast.Call)
                 and isinstance(n.func, ast.Name) and n.func.id in definitions}
        if Counter(call.id for call in calls) != edges[name]:
            return set()
        for target in calls:
            if target.id in coroutines:
                call = parents[target]
                parent = parents[call]
                if target.id == "export":
                    if (not isinstance(parent, ast.Call) or parent.args != [call] or parent.keywords
                            or ast.unparse(parent.func) != "asyncio.run"):
                        return set()
                elif not isinstance(parent, ast.Await):
                    return set()
        uses.update(calls)
    if {n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id in definitions} != uses:
        return set()
    return {n.lineno for n in nodes}


def signed_wallet_commands(modules, users):
    if users["*"] or any(parent / "__init__.py" in modules for parent in (ROOT, *ROOT.parents)):
        return {}
    wrapper = ROOT / "with_sdk_wallet_fixtures.py"
    evidence = {}
    for stem, edges in WALLET_CALLS.items():
        path = ROOT / (stem + ".py")
        tree = modules.get(path)
        if (not tree or users[stem] != (set() if path == wrapper else {wrapper})
                or (path != wrapper and not unique_entry(tree, "main()"))):
            return {}
        lines = wallet_helpers(tree, edges)
        if not lines:
            return {}
        evidence[path] = lines
    # A path mentioned in documentation or in another argument is not an
    # invocation. All child exits must be checked before starting pytest.
    launch = ast.parse("""
if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("Supply an SDK test command")
    with tempfile.TemporaryDirectory() as temporary:
        run_tests(Path(temporary), sys.argv[1:])
""")
    if ast.dump(modules[wrapper].body[-1]) != ast.dump(launch.body[0]):
        return {}
    run = next(n for n in modules[wrapper].body if isinstance(n, ast.FunctionDef) and n.name == "run_tests")
    loops = [n for n in run.body if isinstance(n, ast.For)]
    if len(loops) != 1 or len(loops[0].body) != 1 or loops[0].orelse:
        return {}
    loop = loops[0]
    if (ast.unparse(run.body[0]) != "providers = build_providers()"
            or ast.unparse(loop.target) != "(script, package, directory)"
            or ast.unparse(loop.iter) != "(('export_wallet_submission_fixtures.py', SUBMISSION, submission), "
                                          "('export_wallet_presentation_records.py', PRESENTATION, presentation))"
            or ast.unparse(loop.body[0]) != "subprocess.run([sys.executable, Path(__file__).with_name(script), "
                                            "providers[package], directory], check=True)"
            or ast.unparse(run.body[-1]) != "subprocess.run(command, env=env, check=True)"):
        return {}
    return evidence


def helper_inventory(modules, evidence):
    # Method names recur across doubles. Bind each observed call to its
    # declaring class and distinguish a constructor from a same-name function.
    records = []
    for path, lines in evidence.items():
        for node in modules[path].body:
            is_class = isinstance(node, ast.ClassDef)
            if (is_class or isinstance(node, ast.FunctionDef)) and node.lineno in lines:
                records.append((path.name, node.name, node.lineno, is_class))
            if is_class:
                records.extend((path.name, f"{node.name}.{method.name}", method.lineno, False)
                               for method in node.body if isinstance(method, ast.FunctionDef) and method.lineno in lines)
    if len(records) != sum(map(len, evidence.values())):
        return None
    return hashlib.sha256(json.dumps(sorted(records)).encode()).hexdigest()


def qualify_programs(modules, users, collected, references, reachable, *, signed=False):
    """Bind private helper locations to the executed test run on the reviewed tree."""
    commands = signed_wallet_commands(modules, users) if signed else {}
    evidence = exercise_helpers(modules, users, collected, references, reachable, signed=bool(commands))
    digest = helper_inventory(modules, evidence)
    expected = ("308a76b18e438c763825664702158bf6054ded2b39415fae6ceeba8260012907" if commands else
                "d91ed8940781e05c2a633a09485e39588a5ccc0e1fd06dc874eda573c9613de9")
    if digest == expected:
        for path, lines in evidence.items():
            collected[path].update(lines)
        for path, lines in wheel_hooks(modules, users, collected).items():
            collected.setdefault(path, set()).update(lines)
        collected.update(commands)
    collected.update(local_programs(modules, users, references, reachable))
