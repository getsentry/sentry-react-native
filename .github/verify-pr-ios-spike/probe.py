#!/usr/bin/env python3
"""Test workflow script for an iOS verify-pr run on a macOS runner.

Runs from a checkout of main, against the `ref` checkout in $VERIFY_REF_DIR.
Builds samples/react-native for the iOS simulator (Release, New Architecture)
without the PR (its `packages/core` diff from $BASE_SHA reverse-applied) and
with it, rebuilding `packages/core` before each side so each app bundles its own
JavaScript. When the diff has native iOS files, CocoaPods runs again before the
"with" build where the pod's file set or its codegen spec changed, and the
"with" build is incremental, so each app is built from its own side's native
code. Then it checks that the two apps differ where the diff says they should:
the JavaScript bundle for a change under packages/core/src, and, for native iOS
files, that the "with" build compiled each of them. Then it runs the flow in
$VERIFY_FLOW on each side, on one simulator, with the run ids the workflow
passes in. After each flow it reads the ids of the JavaScript error
events the app sent from the unified log's `'Event beforeSend:'` lines. The
events are read back from Sentry by verify-pr-spike.yml's fetch-only mode.

The app is launched with `simctl launch --stdout --stderr`, not by Maestro,
because sentry-cocoa's debug output goes to stdout until the React Native SDK
moves it to NSLog, and Maestro's launchApp drops stdout. A flow for this
workflow therefore doesn't launch the app on iOS.

Each subcommand is one workflow step. Results go to $RUNNER_TEMP/verify-pr-ios-spike,
which the workflow uploads.
"""

import argparse
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

# The main checkout: this script and its warm-up flow.
MAIN = Path(__file__).resolve().parent
# The `ref` checkout: the code under test.
REPO = Path(os.environ["VERIFY_REF_DIR"]).resolve()
SAMPLE = REPO / "samples" / "react-native"
APP = SAMPLE / "sentryreactnativesample.app"
XCODEBUILD_LOG = SAMPLE / "ios" / "xcodebuild.log"
FLOWS = REPO / ".agents/skills/verify-pr/flows"
# Validated by the `validate` step against a fixed pattern under FLOWS.
FLOW = REPO / os.environ["VERIFY_FLOW"]
APP_ID = "io.sentry.reactnative.sample"
OUT = Path(os.environ["RUNNER_TEMP"]) / "verify-pr-ios-spike"
RESULTS = OUT / "results.json"
PATCH = OUT / f"pr{os.environ['VERIFY_PR']}.patch"
SIDES = ("without", "with")
CORE = "packages/core"
CORE_SRC = f"{CORE}/src/"
# Same exclusions as spike.py and the skill's patch (SKILL.md step 2).
PATCH_PATHS = (
    CORE,
    f":!{CORE}/test",
    f":!{CORE}/RNSentryAndroidTester",
    f":!{CORE}/RNSentryCocoaTester",
)
# What RNSentry.podspec compiles for iOS (`source_files`, minus `exclude_files`),
# and the files that define the pod itself.
NATIVE_IOS_DIRS = (f"{CORE}/ios/", f"{CORE}/cpp/")
NATIVE_IOS_EXCLUDED = (f"{CORE}/ios/include/",)
NATIVE_IOS_SUFFIXES = (".h", ".m", ".mm", ".swift", ".cpp")
# The native files xcodebuild compiles itself; a header is compiled with them.
COMPILED_SUFFIXES = (".m", ".mm", ".swift", ".cpp")
POD_DEFINITION = (f"{CORE}/RNSentry.podspec", f"{CORE}/scripts/sentry_utils.rb")
# The New Architecture codegen spec (package.json `codegenConfig.jsSrcsDir`).
# CocoaPods generates its native code, so a change needs `pod install` again.
CODEGEN_SPEC = re.compile(rf"{re.escape(CORE_SRC)}js/(?:.*/)?(?:Native\w+|\w+NativeComponent)\.tsx?")
# Fetch depths to try until the merge base of $BASE_SHA and HEAD is present.
MERGE_BASE_DEPTHS = (50, 500, 5000)
# A string literal from samples/react-native/src/verifyRun.ts, in both bundles.
BUNDLE_STRING = b"verify.run_id"
# Time for queued envelopes to be sent after the flow, before the next install.
SEND_WAIT_SECONDS = 30
# Time for `log stream` to write the last lines before it is stopped.
LOG_FLUSH_SECONDS = 3
# The sample's beforeSend log line (samples/react-native/src/App.tsx), one per
# error event the JavaScript SDK sends.
BEFORE_SEND_EVENT_ID = re.compile(r"'Event beforeSend:', '([0-9a-f]{32})'")
# Each phase's start and end marks, for the summary.
PHASES = (
    ("setup", "job_start", "setup_done"),
    ("sdk_install_build", "setup_done", "sdk_built"),
)


def load():
    if RESULTS.exists():
        return json.loads(RESULTS.read_text())
    return {"marks": {}, "timings": {}, "runner": {}, "patch": {}, "builds": {}, "apps": {}, "runs": {}}


def save(results):
    OUT.mkdir(parents=True, exist_ok=True)
    RESULTS.write_text(json.dumps(results, indent=2) + "\n")


def run(cmd, **kwargs):
    print("+", " ".join(str(c) for c in cmd), flush=True)
    return subprocess.run(cmd, check=True, **kwargs)


def out(cmd):
    return run(cmd, capture_output=True, text=True).stdout.strip()


def git(*args, **kwargs):
    return run(["git", "-C", str(REPO), *args], **kwargs)


def git_out(*args):
    return git(*args, capture_output=True, text=True).stdout.strip()


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def cmd_validate(_args):
    # Same patterns as verify-pr-spike.yml's "Validate the inputs" step.
    patterns = {
        "ref": ("INPUT_REF", r"verify/[A-Za-z0-9._-]+"),
        "pr": ("INPUT_PR", r"[0-9]+"),
        "base_sha": ("INPUT_BASE_SHA", r"[0-9a-fA-F]{40}"),
        # No segment starts with a dot, so no "..".
        "flow": (
            "INPUT_FLOW",
            r"\.agents/skills/verify-pr/flows/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*/)*"
            r"[A-Za-z0-9_-][A-Za-z0-9._-]*\.ya?ml",
        ),
    }
    # Names only: an input's value is never printed.
    invalid = [
        name for name, (variable, pattern) in patterns.items()
        if not re.fullmatch(pattern, os.environ[variable])
    ]
    if invalid:
        sys.exit(f"invalid inputs: {', '.join(invalid)}")
    print("inputs are valid")


def cmd_no_token(_args):
    if "SENTRY_AUTH_TOKEN" in os.environ:
        sys.exit("SENTRY_AUTH_TOKEN is set in this job")
    print("SENTRY_AUTH_TOKEN is not set")


def cmd_flow(_args):
    # Before any build: the flow must be a file on the ref branch, under FLOWS.
    flow = FLOW.resolve()
    if not flow.is_relative_to(FLOWS.resolve()) or not flow.is_file():
        sys.exit(f"the flow is not a file under {FLOWS.relative_to(REPO)} on the ref branch")
    print(f"flow: {FLOW.relative_to(REPO)}")


def cmd_mark(args):
    results = load()
    results["marks"][args.name] = time.time()
    save(results)


def cmd_disk(args):
    usage = shutil.disk_usage("/System/Volumes/Data")
    results = load()
    results.setdefault("disk_free_gb", {})[args.label] = round(usage.free / 2**30, 1)
    save(results)


def cmd_runner_info(_args):
    results = load()
    results["runner"] = {
        "runner_name": os.environ.get("RUNNER_NAME"),
        "image_os": os.environ.get("ImageOS"),
        "image_version": os.environ.get("ImageVersion"),
        "macos": out(["sw_vers", "-productVersion"]),
        "cpu": out(["sysctl", "-n", "machdep.cpu.brand_string"]),
        "cpus": int(out(["sysctl", "-n", "hw.ncpu"])),
        "memory_gb": round(int(out(["sysctl", "-n", "hw.memsize"])) / 2**30),
        "xcode": out(["xcodebuild", "-version"]).splitlines(),
    }
    save(results)
    print(json.dumps(results["runner"], indent=2))


def is_native_ios(path):
    if path in POD_DEFINITION:
        return True
    return (
        path.startswith(NATIVE_IOS_DIRS)
        and not path.startswith(NATIVE_IOS_EXCLUDED)
        and path.endswith(NATIVE_IOS_SUFFIXES)
    )


def fetch_merge_base(base, head):
    """Deepens the shallow checkout until `base...head` has a merge base."""
    for depth in MERGE_BASE_DEPTHS:
        git("fetch", "--no-tags", f"--depth={depth}", "origin", base, head)
        found = subprocess.run(
            ["git", "-C", str(REPO), "merge-base", base, head],
            capture_output=True, text=True, check=False,
        )
        if found.returncode == 0:
            return found.stdout.strip()
    sys.exit(f"no merge base of the base sha and HEAD within {MERGE_BASE_DEPTHS[-1]} commits")


def cmd_revert(_args):
    base = os.environ["BASE_SHA"].lower()
    head = git_out("rev-parse", "HEAD")
    merge_base = fetch_merge_base(base, head)
    diff_range = f"{base}...HEAD"
    OUT.mkdir(parents=True, exist_ok=True)
    with PATCH.open("w") as patch:
        git("diff", diff_range, "--", *PATCH_PATHS, stdout=patch)
    status = git_out("diff", "--name-status", diff_range, "--", *PATCH_PATHS).splitlines()
    if not status:
        sys.exit(f"git diff {diff_range} changes nothing under {CORE}")
    # "M\tpath", "A\tpath", "D\tpath", or "R100\told\tnew".
    changes = [line.split("\t") for line in status]
    files = [change[-1] for change in changes]
    native = [change[-1] for change in changes if any(is_native_ios(p) for p in change[1:])]
    # The native files that exist with the PR: not deleted.
    native_with = [change[-1] for change in changes if change[0] != "D" and is_native_ios(change[-1])]
    # Pod install again before the "with" build when the pod's file set, its
    # definition or its codegen spec differs between the sides.
    pod_reasons = []
    if any(change[0][0] != "M" and any(is_native_ios(p) for p in change[1:]) for change in changes):
        pod_reasons.append("native iOS files added, deleted or renamed")
    if any(p in POD_DEFINITION for change in changes for p in change[1:]):
        pod_reasons.append("pod definition changed")
    if any(CODEGEN_SPEC.fullmatch(p) for change in changes for p in change[1:]):
        pod_reasons.append("codegen spec changed")
    results = load()
    results["patch"] = {
        "base_sha": base,
        "merge_base": merge_base,
        "head": head,
        "files": files,
        "changes_core_src": any(f.startswith(CORE_SRC) for f in files),
        "native_ios_files": native,
        "native_ios_files_with": native_with,
        "pod_install_again": pod_reasons,
    }
    save(results)
    print(json.dumps(results["patch"], indent=2))
    git("apply", "-R", "--check", str(PATCH))
    git("apply", "-R", str(PATCH))


def cmd_restore(_args):
    git("apply", str(PATCH))


def cmd_pods(args):
    results = load()
    reasons = results["patch"]["pod_install_again"]
    if args.side == "with" and not reasons:
        results["builds"].setdefault("with", {})["pod_install"] = "skipped: same pod files on both sides"
        save(results)
        return
    start = time.time()
    # The sample workflow's "Install App Pods" step: Release, New Architecture.
    env = dict(os.environ, ENABLE_PROD="1", ENABLE_NEW_ARCH="1")
    run([str(SAMPLE / "scripts/pod-install.sh")], env=env, cwd=SAMPLE)
    build = results["builds"].setdefault(args.side, {})
    build["pod_install"] = "first build" if args.side == "without" else f"again: {', '.join(reasons)}"
    build["pod_install_seconds"] = round(time.time() - start)
    save(results)


def compiled_sources(log):
    """The RNSentry sources xcodebuild compiled, from its raw log, as paths under packages/core."""
    found = set()
    for line in log.splitlines():
        if not line.startswith(("CompileC ", "SwiftCompile ", "CompileSwift ")):
            continue
        # The pod's sources show through the sample's node_modules symlink or as
        # packages/core, depending on how CocoaPods resolved the path. One
        # SwiftCompile line can list several files.
        found.update(re.findall(
            r"(?<!\S)\S*/(?:packages/core|node_modules/@sentry/react-native)/((?:ios|cpp)/\S+)(?!\S)",
            line,
        ))
    return sorted(f"{CORE}/{path}" for path in found if path.endswith(COMPILED_SUFFIXES))


def app_digests(app):
    executable = app / plistlib.loads((app / "Info.plist").read_bytes())["CFBundleExecutable"]
    native = hashlib.sha256(executable.read_bytes())
    frameworks = app / "Frameworks"
    for path in sorted(frameworks.rglob("*")) if frameworks.exists() else ():
        if path.is_file():
            native.update(str(path.relative_to(app)).encode())
            native.update(path.read_bytes())
    bundle = app / "main.jsbundle"
    return {
        "bundle_sha256": sha256(bundle),
        "bundle_has_run_tag_string": BUNDLE_STRING in bundle.read_bytes(),
        "executable_sha256": sha256(executable),
        "native_sha256": native.hexdigest(),
    }


def cmd_build(args):
    side = args.side
    start = time.time()
    # The sample workflow's "Build iOS App" step. Its DerivedData is under the
    # sample, so the second build is incremental.
    env = dict(os.environ, CONFIG="Release", TOOLCHAINS="com.apple.dt.toolchain.XcodeDefault")
    run([str(SAMPLE / "scripts/build-ios.sh")], env=env)
    elapsed = round(time.time() - start)
    log = XCODEBUILD_LOG.read_text(errors="replace")
    shutil.copy(XCODEBUILD_LOG, OUT / f"xcodebuild-{side}.log")
    shutil.copytree(APP, OUT / f"{side}.app", symlinks=True, dirs_exist_ok=True)
    results = load()
    build = results["builds"].setdefault(side, {})
    build.update({
        "xcodebuild": "clean" if side == "without" else "incremental",
        "xcodebuild_seconds": elapsed,
        "compiled_rnsentry_sources": compiled_sources(log),
        # xcodebuild escapes the spaces in a phase name.
        "ran_bundle_phase": bool(re.search(r"^PhaseScriptExecution Bundle(?:\\ | )React", log, re.M)),
        # The app's executable is linked per architecture, then combined.
        "linked_app": bool(re.search(
            r"^Ld \S*/sentryreactnativesample\.build/Objects-normal/\S+/Binary/sentryreactnativesample ",
            log, re.M,
        )),
    })
    results["apps"][side] = app_digests(OUT / f"{side}.app")
    save(results)


def cmd_check_apps(_args):
    results = load()
    apps = results["apps"]
    patch = results["patch"]
    differ = {
        "bundle": apps["without"]["bundle_sha256"] != apps["with"]["bundle_sha256"],
        "executable": apps["without"]["executable_sha256"] != apps["with"]["executable_sha256"],
        "native": apps["without"]["native_sha256"] != apps["with"]["native_sha256"],
    }
    # Recorded only: a relink changes the executable even when nothing was
    # compiled (#7138's JavaScript-only diff), so these hashes prove nothing.
    apps["differ"] = differ
    # The "with" build must have compiled each native file the diff leaves on
    # that side, so the "with" app runs the PR's native code.
    changed = sorted(f for f in patch["native_ios_files_with"] if f.endswith(COMPILED_SUFFIXES))
    compiled = set(results["builds"]["with"]["compiled_rnsentry_sources"])
    apps["native_files_not_compiled_with"] = [f for f in changed if f not in compiled]
    save(results)
    print(json.dumps(apps, indent=2))
    failures = []
    if patch["changes_core_src"] and not differ["bundle"]:
        failures.append(f"the PR changes files under {CORE_SRC} but both apps bundle the same JavaScript")
    if apps["native_files_not_compiled_with"]:
        failures.append(
            "the build with the PR didn't compile these changed native files: "
            + ", ".join(apps["native_files_not_compiled_with"])
        )
    if failures:
        sys.exit("; ".join(failures))


def newest_iphone():
    listing = json.loads(out(["xcrun", "simctl", "list", "devices", "available", "-j"]))
    runtimes = []
    for runtime, devices in listing["devices"].items():
        # com.apple.CoreSimulator.SimRuntime.iOS-26-5
        if ".SimRuntime.iOS-" not in runtime:
            continue
        version = tuple(int(part) for part in runtime.rsplit("iOS-", 1)[1].split("-"))
        iphones = [d for d in devices if d["name"].startswith("iPhone") and d["isAvailable"]]
        if iphones:
            runtimes.append((version, runtime, iphones))
    if not runtimes:
        sys.exit("no available iPhone simulator")
    version, runtime, iphones = max(runtimes, key=lambda entry: entry[0])
    # Prefer a plain current model, such as "iPhone 17", over Pro, Air or e.
    iphones.sort(key=lambda d: (len(d["name"]), d["name"]))
    return version, runtime, iphones[0]


def cmd_boot(_args):
    results = load()
    start = time.time()
    version, runtime, device = newest_iphone()
    udid = device["udid"]
    run(["xcrun", "simctl", "boot", udid])
    run(["xcrun", "simctl", "bootstatus", udid, "-b"])
    booted = time.time()
    # Same warm-up as the sample workflow: SpringBoard and system services are
    # ready once an app has launched once.
    run(["xcrun", "simctl", "launch", udid, "com.apple.Preferences"])
    time.sleep(5)
    run(["xcrun", "simctl", "terminate", udid, "com.apple.Preferences"])
    results["simulator"] = {
        "udid": udid,
        "name": device["name"],
        "runtime": runtime,
        "ios": ".".join(str(part) for part in version),
    }
    results["timings"]["simulator_boot"] = round(booted - start)
    results["timings"]["simulator_warmup"] = round(time.time() - booted)
    save(results)


def maestro(udid, flow, test_output, variables=()):
    started = time.time()
    test_output.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [
            "maestro", "--device", udid, "test",
            *(arg for variable in variables for arg in ("-e", variable)),
            "--test-output-dir", str(test_output),
            str(flow),
        ],
        # Screenshots from `takeScreenshot` may land in the working directory.
        cwd=test_output,
        check=False,
    )
    return proc.returncode, round(time.time() - started)


def launch(udid, run_dir, args):
    # stdout to a file is fully buffered, so a crash would lose the last lines.
    # simctl passes SIMCTL_CHILD_* to the app without the prefix, and Foundation
    # turns stdio buffering off with NSUnbufferedIO=YES, as Xcode does.
    env = {**os.environ, "SIMCTL_CHILD_NSUnbufferedIO": "YES"}
    run(
        [
            "xcrun", "simctl", "launch", "--terminate-running-process",
            f"--stdout={run_dir / 'app.stdout.log'}",
            f"--stderr={run_dir / 'app.stderr.log'}",
            udid, APP_ID, *args,
        ],
        env=env,
    )


def run_side(side, results, udid):
    pr = os.environ["VERIFY_PR"]
    # Set by the workflow from github.run_id; verify-pr-spike.yml's fetch-only
    # mode builds the same ids from `fetch_run_id`.
    run_id = os.environ[f"RUN_ID_{side.upper()}"]
    commit = git_out("rev-parse", "--short", "HEAD")
    if side == "without":
        # HEAD with its diff from the base sha reversed.
        commit = f"{commit}-{os.environ['BASE_SHA'].lower()[:7]}"
    run_dir = OUT / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    record = {"run_id": run_id, "commit": commit}
    results["runs"][side] = record
    start = time.time()

    subprocess.run(["xcrun", "simctl", "uninstall", udid, APP_ID], check=False)
    run(["xcrun", "simctl", "install", udid, str(OUT / f"{side}.app")])
    executable = plistlib.loads((OUT / f"{side}.app" / "Info.plist").read_bytes())["CFBundleExecutable"]

    log_path = run_dir / "app.unified.log"
    with log_path.open("w") as log_file:
        stream = subprocess.Popen(
            [
                "xcrun", "simctl", "spawn", udid, "log", "stream",
                "--level", "debug", "--style", "compact",
                "--predicate", f'process == "{executable}"',
            ],
            stdout=log_file,
            stderr=subprocess.STDOUT,
        )
        try:
            record["flow_start_utc"] = utc_now()
            launch(udid, run_dir, ["-verifyPr", pr, "-verifyCommit", commit, "-verifyRunId", run_id])
            code, record["flow_seconds"] = maestro(
                udid, FLOW, run_dir,
                (f"VERIFY_PR={pr}", f"VERIFY_COMMIT={commit}", f"VERIFY_RUN_ID={run_id}"),
            )
            record["flow_end_utc"] = utc_now()
            record["maestro_exit"] = code
            time.sleep(SEND_WAIT_SECONDS)
            time.sleep(LOG_FLUSH_SECONDS)
        finally:
            stream.terminate()
            stream.wait(timeout=30)

    log = log_path.read_text(errors="replace")
    record["log_run_id_lines"] = log.count(run_id)
    record["event_ids"] = list(dict.fromkeys(BEFORE_SEND_EVENT_ID.findall(log)))
    # An all-black screenshot compresses to a few KB; a real one is much larger.
    record["screenshot_bytes"] = {
        str(p.relative_to(run_dir)): p.stat().st_size for p in sorted(run_dir.rglob("*.png"))
    }
    results["timings"][f"run_{side}"] = round(time.time() - start)
    return code


def cmd_run(_args):
    results = load()
    udid = results["simulator"]["udid"]
    code, results["timings"]["maestro_warmup"] = maestro(udid, MAIN / "flows" / "warmup.yml", OUT / "maestro-warmup")
    results["maestro_warmup_exit"] = code
    save(results)
    failures = []
    for side in SIDES:
        if run_side(side, results, udid) != 0:
            failures.append(f"the Maestro flow failed for {side}")
        if not results["runs"][side]["event_ids"]:
            failures.append(f"no 'Event beforeSend:' event id in the unified log for {side}")
        save(results)
    if failures:
        sys.exit("; ".join(failures))


def cmd_summary(_args):
    results = load()
    marks = results["marks"]
    timings = results["timings"]
    for name, first, last in PHASES:
        if first in marks and last in marks:
            timings[name] = round(marks[last] - marks[first])
    if "job_start" in marks:
        timings["job_total"] = round(time.time() - marks["job_start"])
    save(results)
    run_id = os.environ["GITHUB_RUN_ID"]
    lines = [
        f"## verify-pr iOS test run for #{os.environ['VERIFY_PR']}",
        "",
        "| side | verify.run_id | 'Event beforeSend:' ids |",
        "| --- | --- | --- |",
    ]
    for side in SIDES:
        record = results["runs"].get(side, {})
        ids = ", ".join(record.get("event_ids", [])) or "none"
        lines.append(f"| {side} | {record.get('run_id', 'not recorded')} | {ids} |")
    lines += [
        "",
        f"Read them with verify-pr-spike.yml's fetch-only mode, `fetch_run_id` {run_id}.",
        "",
        "```json",
        json.dumps(results, indent=2),
        "```",
    ]
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as fh:
            fh.write("\n".join(lines) + "\n")
    print("\n".join(lines))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(required=True)
    sub.add_parser("mark").add_argument("name")
    sub.add_parser("disk").add_argument("label")
    for name in ("pods", "build"):
        sub.add_parser(name).add_argument("side", choices=SIDES)
    commands = {
        "validate": cmd_validate, "no-token": cmd_no_token, "flow": cmd_flow,
        "mark": cmd_mark, "disk": cmd_disk, "runner-info": cmd_runner_info,
        "revert": cmd_revert, "restore": cmd_restore, "pods": cmd_pods,
        "build": cmd_build, "check-apps": cmd_check_apps, "boot": cmd_boot,
        "run": cmd_run, "summary": cmd_summary,
    }
    for name, handler in commands.items():
        (sub.choices.get(name) or sub.add_parser(name)).set_defaults(handler=handler)
    args = parser.parse_args()
    args.handler(args)


if __name__ == "__main__":
    main()
