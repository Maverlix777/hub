#!/usr/bin/env python3
"""Run every offline test suite in the tree and write one pass/fail summary.

Usage:
  python3 tools/run_offline_tests.py                    run all; exit 1 if a suite fails
  python3 tools/run_offline_tests.py --out DIR          also write DIR/summary.{md,json} and DIR/logs/
  python3 tools/run_offline_tests.py --self-test --out DIR
        real run into DIR/real/ (a red result is recorded, not fatal), then an
        injected failing run into DIR/injected/ that must exit non-zero.
        The result is written to DIR/self-test.md.

Suites needing sockets, a browser or a package absent from node_modules are
listed as skipped and never started. Standard library only.
"""
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import sys
import tempfile
import time

TIMEOUT_S = 300
REPO = Path(__file__).resolve().parents[1]

# Never started, whatever else changes.
NEEDS_SOCKETS = ("tools/test_hub_presence.py", "test/subpath-server.test.js")
OFFLINE_CJS = ("tests/check-csp.cjs", "tests/check-downloads.cjs")
EXPECTED_NAMES = ("characterization", "negative-path", "fix-regression")

NODE_BUILTINS = frozenset(
    "assert async_hooks buffer child_process cluster console constants crypto dgram "
    "diagnostics_channel dns domain events fs http http2 https inspector module net os "
    "path perf_hooks process punycode querystring readline repl stream string_decoder "
    "sys timers tls trace_events tty url util v8 vm wasi worker_threads zlib".split()
)
IMPORT_PATTERNS = tuple(re.compile(pattern, re.M) for pattern in (
    r"""(?:^|;)\s*(?:import|export)\b[^'";()]*?\bfrom\s*['"]([^'"\n]+)['"]""",
    r"""(?:^|;)\s*import\s*['"]([^'"\n]+)['"]""",
    r"""\bimport\s*\(\s*['"]([^'"\n]+)['"]""",
    r"""\brequire\s*\(\s*['"]([^'"\n]+)['"]""",
))


def resolve_relative(source, spec):
    base = source.parent / spec
    for candidate in (base, *(base.with_name(base.name + ext) for ext in (".js", ".cjs", ".mjs")),
                      base / "index.js"):
        if candidate.is_file():
            return candidate.resolve()
    return None


def scan_imports(root, entry):
    """Follow relative imports from entry; return (packages, visited files)."""
    packages, seen, queue = set(), set(), [(root / entry).resolve()]
    while queue:
        source = queue.pop()
        if source in seen:
            continue
        seen.add(source)
        text = source.read_text(encoding="utf-8", errors="replace")
        for pattern in IMPORT_PATTERNS:
            for spec in pattern.findall(text):
                if spec.startswith("."):
                    target = resolve_relative(source, spec)
                    if target:
                        queue.append(target)
                elif not spec.startswith(("node:", "/", "#")):
                    parts = spec.split("/")
                    if parts[0] not in NODE_BUILTINS:
                        packages.add("/".join(parts[:2 if spec.startswith("@") else 1]))
    return packages, seen


def files(root, pattern):
    return sorted(p.relative_to(root).as_posix() for p in root.glob(pattern) if p.is_file())


def missing_reason(root, packages):
    missing = sorted(p for p in packages if not (root / "node_modules" / p).is_dir())
    return f"skipped: missing dependency {', '.join(missing)}" if missing else None


def discover(root):
    """Return a list of dicts: suite, kind, and either command or skip reason."""
    suites, imported_by = [], {}

    for name in files(root, "test/*.test.js"):
        if name in NEEDS_SOCKETS:
            suites.append({"suite": name, "skip": "skipped: needs sockets"})
            continue
        packages, seen = scan_imports(root, name)
        for path in seen:
            if path.is_relative_to(root):
                imported_by.setdefault(path.relative_to(root).as_posix(), name)
        suites.append({"suite": name, "kind": "node-test", "skip": missing_reason(root, packages),
                       "command": ["node", "--experimental-sqlite", "--test", name]})

    for name in files(root, "tests/check-*.py"):
        suites.append({"suite": name, "kind": "script", "command": ["python3", name]})

    for name in files(root, "tests/*.cjs"):
        if name in OFFLINE_CJS:
            packages, _ = scan_imports(root, name)
            suites.append({"suite": name, "kind": "script", "skip": missing_reason(root, packages),
                           "command": ["node", name]})
        elif name in imported_by and not scan_imports(root, name)[0]:
            # An offline node:test module: its wrapper in test/ is the suite that runs it.
            wrapper = imported_by[name]
            suites.append({"suite": name, "skip": f"skipped: not run directly; imported by {wrapper}"})
        else:
            suites.append({"suite": name, "skip": "skipped: needs browser/sockets"})

    for name in files(root, "tools/test_*.py"):
        reason = ("skipped: needs sockets" if name in NEEDS_SOCKETS
                  else "skipped: not on the offline allow-list")
        suites.append({"suite": name, "skip": reason})

    names = [p.name.lower().replace("_", "-")
             for top in ("test", "tests", "tools") for p in (root / top).rglob("*") if p.is_file()]
    for wanted in EXPECTED_NAMES:
        if not any(wanted in name for name in names):
            suites.append({"suite": wanted, "absent": True})
    return suites


def execute(root, command):
    """Run one suite in its own process group; return (exit code or None, output)."""
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    env.pop("NODE_TEST_CONTEXT", None)
    try:
        process = subprocess.Popen(command, cwd=root, env=env, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   start_new_session=True)
    except OSError as error:
        return 127, f"cannot start: {error}\n"
    try:
        output, _ = process.communicate(timeout=TIMEOUT_S)
        code = process.returncode
    except subprocess.TimeoutExpired:
        code = None
    finally:
        try:
            os.killpg(process.pid, signal.SIGKILL)  # no stragglers
        except (ProcessLookupError, PermissionError):
            pass
    if code is None:
        output, _ = process.communicate()
    return code, output.decode("utf-8", errors="replace")


def run_suite(root, suite):
    row = {"suite": suite["suite"], "status": "skipped", "tests": None, "passed": None,
           "failed": None, "duration_s": None, "command": "not run", "note": ""}
    if suite.get("absent"):
        row.update(status="not present", note="not present on this base")
        return row, None
    if suite.get("skip"):
        row["note"] = suite["skip"]
        return row, None

    start = time.monotonic()
    code, output = execute(root, suite["command"])
    row["duration_s"] = round(time.monotonic() - start, 2)
    row["command"] = shlex.join(suite["command"])
    ok = code == 0
    notes = [f"timeout after {TIMEOUT_S} s" if code is None else "" if ok else f"exit code {code}"]

    if suite["kind"] == "node-test":
        # "# tests N" is TAP; newer Node prints the same counters with an info sign.
        counts = {key: int(value) for key, value in
                  re.findall(r"^(?:#|ℹ) (tests|pass|fail|cancelled) (\d+)\s*$", output, re.M)}
        if {"tests", "pass", "fail"} <= counts.keys():
            failed = counts["fail"] + counts.get("cancelled", 0)
            ok = ok and failed == 0
            row.update(tests=counts["tests"], passed=counts["pass"], failed=failed)
        else:
            ok = False
            notes.append("no test counts in output")
            row.update(tests=1, passed=0, failed=1)
    else:
        row.update(tests=1, passed=int(ok), failed=int(not ok))

    row["status"] = "pass" if ok else "fail"
    row["note"] = "; ".join(n for n in notes if n)
    return row, output


def git_head(root):
    """Read HEAD (and its ref) from disk, including the linked-worktree layout."""
    try:
        git = root / ".git"
        if git.is_file():
            git = (root / git.read_text().split("gitdir:", 1)[1].strip()).resolve()
        head = (git / "HEAD").read_text().strip()
        if not head.startswith("ref:"):
            return head
        ref = head.split(None, 1)[1]
        common = git
        if (git / "commondir").is_file():
            common = (git / (git / "commondir").read_text().strip()).resolve()
        for base in (git, common):
            if (base / ref).is_file():
                return f"{(base / ref).read_text().strip()} ({ref})"
        for line in (common / "packed-refs").read_text().splitlines():
            if line.endswith(" " + ref):
                return f"{line.split()[0]} ({ref})"
        return head
    except (OSError, IndexError):
        return None


def render(report):
    def cell(value):
        return "-" if value in (None, "") else str(value).replace("|", "\\|")

    totals = report["totals"]
    lines = [
        "# Offline test summary", "",
        f"- Overall exit code: {report['exit_code']}",
        f"- Suites: {totals['pass']} pass, {totals['fail']} fail, {totals['skipped']} skipped, "
        f"{totals['not present']} not present",
        f"- Tests in run suites: {totals['tests']} total, {totals['passed']} passed, "
        f"{totals['failed']} failed",
        f"- Git HEAD: {report['git_head'] or 'not readable'}",
        f"- Root (working directory of every suite): `{report['root']}`",
        f"- Runner command: `{report['runner_command']}`", "",
        "| suite | status | tests | passed | failed | duration_s | command | note |",
        "|---|---|---|---|---|---|---|---|",
    ]
    keys = ("suite", "status", "tests", "passed", "failed", "duration_s", "command", "note")
    lines += ["| " + " | ".join(cell(row[k]) for k in keys) + " |" for row in report["suites"]]
    return "\n".join(lines) + "\n"


def run_all(root, out):
    if out:
        (out / "logs").mkdir(parents=True, exist_ok=True)
    rows = []
    for suite in discover(root):
        row, output = run_suite(root, suite)
        rows.append(row)
        print(f"{row['status']:<11} {row['suite']}  {row['note']}".rstrip(), flush=True)
        if output is not None:
            if out:
                log = out / "logs" / (row["suite"].replace("/", "__") + ".log")
                log.write_text(output, encoding="utf-8")
            if row["status"] == "fail":
                print(output[-3000:], flush=True)

    totals = {status: sum(r["status"] == status for r in rows)
              for status in ("pass", "fail", "skipped", "not present")}
    for key in ("tests", "passed", "failed"):
        totals[key] = sum(r[key] or 0 for r in rows)
    # A run that executed nothing proves nothing, but only a failed suite is a failure.
    report = {"exit_code": 1 if totals["fail"] else 0, "git_head": git_head(root),
              "root": str(root), "runner_command": shlex.join(sys.orig_argv),
              "timeout_s": TIMEOUT_S, "totals": totals, "suites": rows}
    if out:
        (out / "summary.json").write_text(
            json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        (out / "summary.md").write_text(render(report), encoding="utf-8")
    print(f"exit {report['exit_code']}: {totals['pass']} pass, {totals['fail']} fail, "
          f"{totals['skipped']} skipped, {totals['not present']} not present")
    return report["exit_code"]


def child_run(out, *extra):
    """Run this script again so that the recorded exit code is a real process result."""
    for name in ("summary.md", "summary.json"):
        (out / name).unlink(missing_ok=True)  # never accept a stale summary
    command = [sys.executable, str(Path(__file__).resolve()), *extra, "--out", str(out)]
    return subprocess.run(command, check=False).returncode, shlex.join(command)


def self_test(out):
    out.mkdir(parents=True, exist_ok=True)
    real_dir, injected_dir = out / "real", out / "injected"
    real_dir.mkdir(exist_ok=True)
    injected_dir.mkdir(exist_ok=True)

    real_code, real_command = child_run(real_dir)
    real_ok = all((real_dir / n).is_file() for n in ("summary.md", "summary.json"))

    with tempfile.TemporaryDirectory(prefix="offline-tests-injected-") as temp:
        root = Path(temp).resolve()
        if root.is_relative_to(REPO):
            raise SystemExit("temporary directory is inside the repository; set TMPDIR elsewhere")
        (root / "test").mkdir()
        (root / "tests").mkdir()
        (root / "package.json").write_text('{"type": "module"}\n')
        (root / "test/injected.test.js").write_text(
            "import { test } from 'node:test';\n"
            "import assert from 'node:assert/strict';\n"
            "test('deliberate failure', () => assert.equal(1, 2));\n")
        (root / "tests/check-injected.py").write_text("raise SystemExit('deliberate failure')\n")
        injected_code, injected_command = child_run(injected_dir, "--root", str(root))

    try:
        summary = json.loads((injected_dir / "summary.json").read_text(encoding="utf-8"))
        failed = sorted(r["suite"] for r in summary["suites"] if r["status"] == "fail")
    except (OSError, ValueError):
        failed = []
    injected_ok = injected_code != 0 and failed == ["test/injected.test.js", "tests/check-injected.py"]
    passed = real_ok and injected_ok

    (out / "self-test.md").write_text("\n".join([
        "# Runner self-test", "",
        f"Result: {'PASS' if passed else 'FAIL'}", "",
        "## (a) Real run",
        f"- Command: `{real_command}`",
        f"- Exit code: {real_code} (recorded only; a red result does not fail the self-test)",
        f"- Summary produced: {'yes' if real_ok else 'NO'} ({real_dir / 'summary.md'})", "",
        "## (b) Injected failures",
        f"- Command: `{injected_command}`",
        f"- Exit code: {injected_code} (must be non-zero)",
        f"- Suites reported as fail: {', '.join(failed) or 'none'}",
        f"- Injected failures detected: {'yes' if injected_ok else 'NO'} "
        f"({injected_dir / 'summary.md'})", "",
    ]), encoding="utf-8")
    print(f"self-test {'PASS' if passed else 'FAIL'}: real exit {real_code}, "
          f"injected exit {injected_code}")
    return 0 if passed else 1


def main():
    parser = argparse.ArgumentParser(description="Run all offline test suites.")
    parser.add_argument("--out", type=Path, help="directory for summary.md and summary.json")
    parser.add_argument("--self-test", action="store_true", help="check the runner itself")
    parser.add_argument("--root", type=Path, default=REPO, help=argparse.SUPPRESS)
    args = parser.parse_args()
    out = args.out.resolve() if args.out else None
    if args.self_test:
        if not out:
            parser.error("--self-test requires --out DIR")
        return self_test(out)
    return run_all(args.root.resolve(), out)


if __name__ == "__main__":
    sys.exit(main())
