# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Hold the compiler session leader until all of its descendants have stopped."""

import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time

GIB = 1024 ** 3
HEARTBEAT_SECONDS = 30
LOW_DISK = 73
INCOMPLETE = 74
cancelled = False


def cancel(_number, _frame):
    # Raising inside Popen could lose the only handle to the direct child.
    global cancelled
    cancelled = True


def free_bytes(root):
    volume = os.statvfs(root)
    return volume.f_bavail * volume.f_frsize


def owned_status(child):
    # ECHILD invalidates ownership. Never fall back to a saved numeric PID.
    return os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)


def monitor(child, reader, completion, parent, root, minimum, deadline):
    last = time.monotonic()
    while not cancelled and time.monotonic() < deadline and os.getppid() == parent:
        if free_bytes(root) < minimum:
            return LOW_DISK
        event = owned_status(child)
        if event is not None:
            return INCOMPLETE
        if time.monotonic() - last > HEARTBEAT_SECONDS:
            return INCOMPLETE
        remaining = max(0, deadline - time.monotonic())
        readable, _, _ = select.select([reader, completion], [], [], min(0.2, remaining))
        if completion in readable:
            return 0 if os.read(completion, 2) == b"1" else INCOMPLETE
        if reader in readable:
            pulse = os.read(reader, 256)
            if pulse:
                if pulse.strip(b"."):
                    return INCOMPLETE
                last = time.monotonic()
            else:
                # Pipe closure can precede the session leader's exit.
                time.sleep(0.01)
    return INCOMPLETE


def session(parent, node, writer, notify):
    # Only this fresh session may signal its own group. If the outer
    # monitor dies, even a blocked Node process cannot strand compilers.
    if os.getsid(0) != os.getpid() or os.getpgrp() != os.getpid():
        return INCOMPLETE
    entry = Path(__file__).with_name("rust-feature-supervisor.mjs")
    try:
        if cancelled or os.getppid() != parent:
            return INCOMPLETE
        child = subprocess.Popen(
            [node, "--max-old-space-size=512", entry, str(writer)],
            pass_fds=(writer,), close_fds=True,
        )
        os.close(writer)
        while not cancelled and os.getppid() == parent:
            try:
                status = child.wait(timeout=0.2)
            except subprocess.TimeoutExpired:
                continue
            # Keep one live process in the group until cleanup. Signalling
            # an empty group can fail even while its leader is unreaped.
            # Only this process holds the completion writer, never Node.
            os.write(notify, b"1" if status == 0 else b"0")
            while not cancelled and os.getppid() == parent:
                time.sleep(0.1)
            break
    finally:
        if cancelled or os.getppid() != parent:
            os.killpg(0, signal.SIGKILL)
    return INCOMPLETE


def run(root, parent, node, deadline, minimum):
    reader, writer = os.pipe()
    completion, notify = os.pipe()
    try:
        child = subprocess.Popen(
            [sys.executable, "-I", "-B", "-S", __file__, "session",
             str(os.getpid()), node, str(writer), str(notify)],
            pass_fds=(writer, notify), start_new_session=True, close_fds=True,
            env={**os.environ, "TMPDIR": root},
        )
    finally:
        os.close(writer)
        os.close(notify)
    try:
        result = monitor(child, reader, completion, parent, root, minimum, deadline)
    finally:
        os.close(reader)
        os.close(completion)
        # Retain the direct child, even on exit, until the group is gone.
        # It is impossible for the OS to recycle an unreaped child's PID.
        early = owned_status(child) is not None
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            # An unexpected early exit never grants evidence.
            early = True
        finally:
            status = child.wait(timeout=5)
    if early or cancelled or os.getppid() != parent or status != -signal.SIGKILL:
        return INCOMPLETE
    return result


def main():
    if not all(hasattr(os, name) for name in ("waitid", "WNOWAIT", "WEXITED", "CLD_EXITED", "P_PID")):
        return INCOMPLETE
    # SIG_IGN for SIGCHLD would permit automatic reaping. Each monitor
    # has exactly one child and one wait owner.
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, cancel)
    if len(sys.argv) == 6 and sys.argv[1] == "session":
        return session(int(sys.argv[2]), sys.argv[3], int(sys.argv[4]), int(sys.argv[5]))
    if len(sys.argv) != 5:
        return INCOMPLETE
    node, parent, budget, minimum = sys.argv[1:]
    if not os.path.isabs(node) or int(parent) != os.getppid() or not 0 < int(budget) <= 3_600_000:
        return INCOMPLETE
    deadline = time.monotonic() + int(budget) / 1000
    with tempfile.TemporaryDirectory(prefix="feature-builds-") as root:
        limit = max(8 * GIB, int(minimum))
        if free_bytes(root) < limit:
            return LOW_DISK
        return run(root, int(parent), node, deadline, limit)


if __name__ == "__main__":
    sys.exit(main())
