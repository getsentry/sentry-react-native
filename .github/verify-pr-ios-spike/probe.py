#!/usr/bin/env python3
"""Probe script for an iOS verify-pr job on a macOS runner.

Runs the sample from main, already built for the iOS simulator, through one
scenario: a JavaScript error event, a native crash, a relaunch and a short wait.
It records how long each phase takes and what the runner is, and keeps the app's
log for the whole scenario from two sources: the unified log (`log stream`), and
the app's stdout and stderr, because sentry-cocoa's debug output goes to stdout
through `print()` until the React Native SDK sends it to `NSLog`. The script
launches the app with `simctl launch --stdout --stderr` for that reason, and
Maestro only taps. There is no with/without comparison and nothing is read back
from Sentry.

Each subcommand is one workflow step. Results go to $RUNNER_TEMP/verify-pr-ios-spike,
which the workflow uploads.
"""

import argparse
import json
import os
import plistlib
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

REPO = Path(os.environ["GITHUB_WORKSPACE"])
APP = REPO / "samples" / "react-native" / "sentryreactnativesample.app"
XCODEBUILD_LOG = REPO / "samples" / "react-native" / "ios" / "xcodebuild.log"
FLOWS = REPO / ".github" / "verify-pr-ios-spike" / "flows"
APP_ID = "io.sentry.reactnative.sample"
OUT = Path(os.environ["RUNNER_TEMP"]) / "verify-pr-ios-spike"
RESULTS = OUT / "results.json"
RUN_ID = f"gh{os.environ['GITHUB_RUN_ID']}-ios"
# Time for the crashed process to go away before the relaunch.
PROCESS_GONE_SECONDS = 15
# Time for `log stream` to write the last lines before it is stopped.
LOG_FLUSH_SECONDS = 3


def load():
    if RESULTS.exists():
        return json.loads(RESULTS.read_text())
    return {"marks": {}, "timings": {}, "runner": {}, "run": {}}


def save(results):
    OUT.mkdir(parents=True, exist_ok=True)
    RESULTS.write_text(json.dumps(results, indent=2) + "\n")


def run(cmd, **kwargs):
    print("+", " ".join(str(c) for c in cmd), flush=True)
    return subprocess.run(cmd, check=True, **kwargs)


def out(cmd):
    return run(cmd, capture_output=True, text=True).stdout.strip()


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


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
        "runner_arch": os.environ.get("RUNNER_ARCH"),
        "image_os": os.environ.get("ImageOS"),
        "image_version": os.environ.get("ImageVersion"),
        "macos": out(["sw_vers", "-productVersion"]),
        "cpu": out(["sysctl", "-n", "machdep.cpu.brand_string"]),
        "cpus": int(out(["sysctl", "-n", "hw.ncpu"])),
        "memory_gb": round(int(out(["sysctl", "-n", "hw.memsize"])) / 2**30),
        "xcode": out(["xcodebuild", "-version"]).splitlines(),
        "developer_dir": out(["xcode-select", "-p"]),
    }
    save(results)
    print(json.dumps(results["runner"], indent=2))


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
    results["run"]["simulator"] = {
        "udid": udid,
        "name": device["name"],
        "runtime": runtime,
        "ios": ".".join(str(part) for part in version),
    }
    results["timings"]["simulator_boot"] = round(booted - start)
    results["timings"]["simulator_warmup"] = round(time.time() - booted)
    save(results)


def maestro(udid, flow, test_output):
    started = time.time()
    proc = subprocess.run(
        [
            "maestro", "--device", udid, "test",
            "--test-output-dir", str(test_output),
            str(FLOWS / flow),
        ],
        # Screenshots from `takeScreenshot` may land in the working directory.
        cwd=OUT,
        check=False,
    )
    return proc.returncode, round(time.time() - started)


def launch(udid, name, args):
    # stdout to a file is fully buffered, so a crash would lose the last lines.
    # simctl passes SIMCTL_CHILD_* to the app without the prefix, and Foundation
    # turns stdio buffering off with NSUnbufferedIO=YES, as Xcode does.
    env = {**os.environ, "SIMCTL_CHILD_NSUnbufferedIO": "YES"}
    # --terminate-running-process: the crashed process may still be shutting down.
    run(
        [
            "xcrun", "simctl", "launch", "--terminate-running-process",
            f"--stdout={OUT / f'{name}.stdout.log'}",
            f"--stderr={OUT / f'{name}.stderr.log'}",
            udid, APP_ID, *args,
        ],
        env=env,
    )


def app_running(udid):
    services = out(["xcrun", "simctl", "spawn", udid, "launchctl", "list"])
    return f"UIKitApplication:{APP_ID}" in services


def cmd_run(_args):
    results = load()
    record = results["run"]
    udid = record["simulator"]["udid"]
    timings = results["timings"]
    commit = os.environ["GITHUB_SHA"][:7]
    args = ["-verifyPr", "ios-probe", "-verifyCommit", commit, "-verifyRunId", RUN_ID]
    record.update({"run_id": RUN_ID, "commit": commit})

    start = time.time()
    run(["xcrun", "simctl", "install", udid, str(APP)])
    timings["install"] = round(time.time() - start)
    executable = plistlib.loads((APP / "Info.plist").read_bytes())["CFBundleExecutable"]
    record["executable"] = executable

    code, timings["maestro_warmup"] = maestro(udid, "warmup.yml", OUT / "maestro-warmup")
    record["maestro_warmup_exit"] = code

    log_file = (OUT / "app.unified.log").open("w")
    stream = subprocess.Popen(
        [
            "xcrun", "simctl", "spawn", udid, "log", "stream",
            "--level", "debug", "--style", "compact",
            "--predicate", f'process == "{executable}"',
        ],
        stdout=log_file,
        stderr=subprocess.STDOUT,
    )
    record["flow_start_utc"] = utc_now()
    flow_start = time.time()
    try:
        start = time.time()
        launch(udid, "launch1", args)
        timings["launch1_command"] = round(time.time() - start)

        code, timings["flow_crash"] = maestro(udid, "crash.yml", OUT / "maestro-crash")
        record["maestro_crash_exit"] = code

        start = time.time()
        while app_running(udid) and time.time() - start < PROCESS_GONE_SECONDS:
            time.sleep(0.5)
        record["process_gone_before_relaunch"] = not app_running(udid)
        timings["wait_process_gone"] = round(time.time() - start)

        record["relaunch_utc"] = utc_now()
        launch(udid, "launch2", args)
        code, timings["flow_relaunched"] = maestro(udid, "relaunched.yml", OUT / "maestro-relaunched")
        record["maestro_relaunched_exit"] = code
        time.sleep(LOG_FLUSH_SECONDS)
    finally:
        stream.terminate()
        stream.wait(timeout=30)
        log_file.close()
    record["flow_end_utc"] = utc_now()
    timings["flow_total"] = round(time.time() - flow_start)

    # The unified log again for the same window, in case `log stream` dropped lines.
    window = datetime.fromtimestamp(flow_start - 5).strftime("%Y-%m-%d %H:%M:%S")
    with (OUT / "app.unified.show.log").open("w") as fh:
        subprocess.run(
            [
                "xcrun", "simctl", "spawn", udid, "log", "show",
                "--info", "--debug", "--style", "compact", "--start", window,
                "--predicate", f'process == "{executable}"',
            ],
            stdout=fh,
            stderr=subprocess.STDOUT,
            check=False,
        )

    # What sentry-cocoa left on disk: an envelope still there was not sent.
    data = out(["xcrun", "simctl", "get_app_container", udid, APP_ID, "data"])
    caches = Path(data) / "Library" / "Caches"
    record["cache_files"] = sorted(
        str(path.relative_to(caches)) for path in caches.rglob("*") if path.is_file()
    )
    for screenshot in OUT.rglob("*.png"):
        record.setdefault("screenshot_bytes", {})[str(screenshot.relative_to(OUT))] = screenshot.stat().st_size
    save(results)
    failed = [key for key in ("maestro_crash_exit", "maestro_relaunched_exit") if record.get(key) != 0]
    if failed:
        sys.exit(f"Maestro failed: {', '.join(failed)}")


def cmd_summary(_args):
    results = load()
    marks = results["marks"]
    timings = results["timings"]
    phases = (
        ("setup", "job_start", "setup_done"),
        ("sdk_install_build", "setup_done", "sdk_built"),
        ("pod_install", "sdk_built", "pods_done"),
        ("app_build", "pods_done", "app_built"),
    )
    for name, first, last in phases:
        if first in marks and last in marks:
            timings[name] = round(marks[last] - marks[first])
    if "job_start" in marks:
        timings["job_total"] = round(time.time() - marks["job_start"])
    if APP.exists():
        app_bytes = sum(path.stat().st_size for path in APP.rglob("*") if path.is_file())
        results["run"]["app_mb"] = round(app_bytes / 2**20, 1)
    if XCODEBUILD_LOG.exists():
        shutil.copy(XCODEBUILD_LOG, OUT / "xcodebuild.log")
    save(results)
    lines = ["## verify-pr iOS probe", "", "```json", json.dumps(results, indent=2), "```"]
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
    commands = {
        "mark": cmd_mark, "disk": cmd_disk, "runner-info": cmd_runner_info,
        "boot": cmd_boot, "run": cmd_run, "summary": cmd_summary,
    }
    for name, handler in commands.items():
        (sub.choices.get(name) or sub.add_parser(name)).set_defaults(handler=handler)
    args = parser.parse_args()
    args.handler(args)


if __name__ == "__main__":
    main()
