#!/usr/bin/env python3
"""Test workflow script for #7127: the verify-pr Android steps on a Linux runner.

Runs from a checkout of main, against the `ref` checkout in $VERIFY_REF_DIR.
Builds the sample without the PR (its `packages/core` diff from $BASE_SHA
reverse-applied) and with it, rebuilding `packages/core` in between so each APK
bundles its own JavaScript, then runs the flow in $VERIFY_FLOW on each build
with the run ids the workflow passes in. Records timings, disk usage and bundle
checks. After each flow it reads the ids of the error events the app sent from
the device log: the JavaScript SDK's, from the sample's beforeSend line, and the
ones sentry-java captured natively, such as a JVM crash, from its debug line.
With $VERIFY_TRANSACTIONS set to `true` it reads the ids of its transactions
too; the `outputs` step hands them to the fetch job, one comma-separated list
per side and kind. With $VERIFY_LINKS_ONLY set to `true` a side needs no event
id, and each side's UTC flow start and end are recorded and printed in the
summary instead, for a person to look its metrics up by hand.

Each subcommand is one workflow step. Results go to $RUNNER_TEMP/verify-pr-spike,
which the workflow uploads.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import TypedDict

# The `ref` checkout: the code under test. This script comes from main.
REPO = Path(os.environ["VERIFY_REF_DIR"]).resolve()
SAMPLE = REPO / "samples" / "react-native"
FLOWS = REPO / ".agents/skills/verify-pr/flows"
# Validated by the workflow against a fixed pattern under FLOWS.
FLOW = REPO / os.environ["VERIFY_FLOW"]
APP_ID = "io.sentry.reactnative.sample"
OUT = Path(os.environ["RUNNER_TEMP"]) / "verify-pr-spike"
RESULTS = OUT / "results.json"
PATCH = OUT / f"pr{os.environ['VERIFY_PR']}.patch"
SIDES = ("without", "with")
# The workflow's `transactions` input: collect transaction ids as evidence.
TRANSACTIONS = os.environ["VERIFY_TRANSACTIONS"] == "true"
# The workflow's `links_only` input: the evidence is a metric, read by hand.
LINKS_ONLY = os.environ["VERIFY_LINKS_ONLY"] == "true"
CORE = "packages/core"
CORE_SRC = f"{CORE}/src/"
# Same exclusions as the skill's patch (SKILL.md step 2).
PATCH_PATHS = (
    CORE,
    f":!{CORE}/test",
    f":!{CORE}/RNSentryAndroidTester",
    f":!{CORE}/RNSentryCocoaTester",
)
# Fetch depths to try until the merge base of $BASE_SHA and HEAD is present.
MERGE_BASE_DEPTHS = (50, 500, 5000)
# Gradle doesn't see packages/core/dist as an input of the JS bundle task, so it
# keeps the previous side's bundle unless these go (references/android.md).
REACT_OUTPUTS = (
    "generated/assets/react/release",
    "generated/res/react/release",
    "generated/sourcemaps/react/release",
    "intermediates/sourcemaps/react/release",
)
# A string literal from samples/react-native/src/verifyRun.ts, so it is in both
# bundles; the check is whether the skill's command reads the Hermes bundle on
# Linux at all.
BUNDLE_STRING = "verify.run_id"
# Time for queued envelopes to be sent after the flow, before the next install.
SEND_WAIT_SECONDS = 30
# The sample's beforeSend log line (samples/react-native/src/App.tsx), one per
# error event the JavaScript SDK sends.
BEFORE_SEND_EVENT_ID = re.compile(r"'Event beforeSend:', '([0-9a-f]{32})'")
# sentry-java's logcat tags: `Sentry` after the native start, `RNSentry` after
# JavaScript restarts the native SDK (RNSentryLogger). Matched on the whole
# message, so the ReactNativeJS lines that forward the same text don't count.
SENTRY_JAVA_TAG = r"(?:Sentry|RNSentry)\s*"
# sentry-java's debug line for each event it captures natively (a JVM crash, a
# native capture call), with the sample's `"debug": true`. JavaScript events
# reach sentry-java as envelopes and don't log it.
NATIVE_CAPTURE_EVENT_ID = re.compile(rf"D {SENTRY_JAVA_TAG}: Capturing event: ([0-9a-f]{{32}})")
# sentry-java's line right before a crash's capture line, on the same thread.
UNCAUGHT_EXCEPTION = re.compile(rf"I {SENTRY_JAVA_TAG}: Uncaught exception received\.")
# A logcat threadtime line: date, time, pid, tid, then level, tag and message.
LOGCAT_LINE = re.compile(r"\S+ \S+\s+(\d+)\s+(\d+) (.*)")
# The sample's beforeSendTransaction log line, one per transaction the
# JavaScript SDK sends.
BEFORE_SEND_TRANSACTION_ID = re.compile(r"'Transaction beforeSend:', '([0-9a-f]{32})'")
# Transaction ids passed to the fetch job per side, the first ones sent; the
# fetch job's MAX_TRANSACTIONS. results.json keeps them all.
MAX_TRANSACTIONS = 10


def load():
    if RESULTS.exists():
        return json.loads(RESULTS.read_text())
    return {"timings": {}, "marks": {}, "disk": {}, "patch": {}, "bundle": {}, "runs": {}}


def save(results):
    OUT.mkdir(parents=True, exist_ok=True)
    RESULTS.write_text(json.dumps(results, indent=2) + "\n")


def run(cmd, **kwargs):
    print("+", " ".join(str(c) for c in cmd), flush=True)
    return subprocess.run(cmd, check=True, **kwargs)


def git(*args, **kwargs):
    return run(["git", "-C", str(REPO), *args], **kwargs)


def git_out(*args):
    return git(*args, capture_output=True, text=True).stdout.strip()


def short_head():
    return git_out("rev-parse", "--short", "HEAD")


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def cmd_mark(args):
    results = load()
    results["marks"][args.name] = time.time()
    save(results)


def cmd_disk(args):
    # The skill checks `df -h /System/Volumes/Data` (macOS). On the runner the
    # workspace and the Android SDK are both on /.
    run(["df", "-h", "/"])
    usage = shutil.disk_usage("/")
    results = load()
    results["disk"][args.label] = round(usage.free / 1e9, 1)
    save(results)


def cmd_kvm(_args):
    # Same as the "Setup KVM" step of sample-application.yml's test-android job.
    run(["sudo", "apt-get", "install", "-y", "--no-install-recommends", "cpu-checker"])
    run(["kvm-ok"])
    rule = 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"\n'
    run(["sudo", "tee", "/etc/udev/rules.d/99-kvm4all.rules"], input=rule, text=True)
    run(["sudo", "udevadm", "control", "--reload-rules"])
    run(["sudo", "udevadm", "trigger", "--name-match=kvm"])


def cmd_flow(_args):
    # Before any build: the flow must be a file on the ref branch, under FLOWS.
    flow = FLOW.resolve()
    if not flow.is_relative_to(FLOWS.resolve()) or not flow.is_file():
        sys.exit(f"the flow is not a file under {FLOWS.relative_to(REPO)} on the ref branch")
    print(f"flow: {FLOW.relative_to(REPO)}")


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
    files = git_out("diff", "--name-only", diff_range, "--", *PATCH_PATHS).splitlines()
    if not files:
        sys.exit(f"git diff {diff_range} changes nothing under {CORE}")
    results = load()
    results["patch"] = {
        "base_sha": base,
        "merge_base": merge_base,
        "head": head,
        "files": files,
        "changes_core_src": any(f.startswith(CORE_SRC) for f in files),
    }
    save(results)
    git("apply", "-R", "--check", str(PATCH))
    git("apply", "-R", str(PATCH))


def cmd_restore(_args):
    git("apply", str(PATCH))


def cmd_build(args):
    side = args.side
    env = dict(os.environ, RN_ARCHITECTURE="new", CONFIG="release")
    start = time.time()
    # Re-bundle from the packages/core/dist that the previous step just built.
    for output in REACT_OUTPUTS:
        shutil.rmtree(SAMPLE / "android/app/build" / output, ignore_errors=True)
    # `yarn build-android-release` drops extra arguments, so call the script it
    # wraps. x86_64 only: the emulator's ABI, instead of all four.
    run(
        [str(SAMPLE / "scripts/build-android.sh"), "-PreactNativeArchitectures=x86_64"],
        env=env,
    )
    elapsed = round(time.time() - start)
    apk = OUT / f"{side}.apk"
    shutil.copyfile(SAMPLE / "app.apk", apk)

    # The skill's stale-bundle check, as written in SKILL.md step 2.
    bundle = OUT / f"{side}.bundle"
    with bundle.open("wb") as out:
        run(["unzip", "-p", str(apk), "assets/index.android.bundle"], stdout=out)
    grep = subprocess.run(
        ["grep", "-a", "-c", BUNDLE_STRING, str(bundle)],
        env=dict(os.environ, LC_ALL="C"),
        capture_output=True,
        text=True,
        check=False,
    )
    if grep.returncode > 1:
        sys.exit(f"grep failed: {grep.stderr}")

    with zipfile.ZipFile(apk) as zf:
        dex = hashlib.sha256()
        for name in sorted(n for n in zf.namelist() if n.startswith("classes") and n.endswith(".dex")):
            dex.update(zf.read(name))

    results = load()
    results["timings"][f"build_{side}"] = elapsed
    results["bundle"][side] = {
        "grep_count": int(grep.stdout.strip() or 0),
        "bundle_sha256": sha256(bundle),
        "dex_sha256": dex.hexdigest(),
    }
    save(results)


def cmd_check_bundles(_args):
    results = load()
    identical = results["bundle"]["without"]["bundle_sha256"] == results["bundle"]["with"]["bundle_sha256"]
    results["bundle"]["identical"] = identical
    save(results)
    print(f"the two JavaScript bundles are {'identical' if identical else 'different'}")
    if identical and results["patch"]["changes_core_src"]:
        sys.exit(f"the PR changes files under {CORE_SRC} but both APKs bundle the same JavaScript")


def adb(*args, **kwargs):
    return run(["adb", *args], **kwargs)


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def logged_ids(pattern, logcat):
    """Event ids from one kind of beforeSend log line, in order, without duplicates."""
    return list(dict.fromkeys(pattern.findall(logcat)))


class NativeEvent(TypedDict):
    event_id: str
    # The line right before the capture line on its thread is sentry-java's
    # uncaught exception line, as for a JVM crash.
    after_uncaught_exception: bool


def native_events(logcat: str, js_ids: list[str]) -> list[NativeEvent]:
    """Events sentry-java captured natively, in order, without duplicates or js_ids."""
    # The last line of each (pid, tid).
    previous: dict[tuple[str, str], str] = {}
    found: dict[str, NativeEvent] = {}
    for line in logcat.splitlines():
        match = LOGCAT_LINE.fullmatch(line.rstrip())
        if not match:
            continue
        pid, tid, message = match.groups()
        capture = NATIVE_CAPTURE_EVENT_ID.fullmatch(message)
        if capture and capture[1] not in js_ids and capture[1] not in found:
            after_uncaught = UNCAUGHT_EXCEPTION.fullmatch(previous.get((pid, tid), "")) is not None
            found[capture[1]] = {"event_id": capture[1], "after_uncaught_exception": after_uncaught}
        previous[(pid, tid)] = message
    return list(found.values())


def run_side(side: str, results: dict[str, dict[str, object]]) -> int:
    pr = os.environ["VERIFY_PR"]
    # Set by the workflow from github.run_id; the fetch job expects the same.
    run_id = os.environ[f"RUN_ID_{side.upper()}"]
    commit = short_head()
    if side == "without":
        # HEAD with its diff from the base sha reversed.
        commit = f"{commit}-{os.environ['BASE_SHA'].lower()[:7]}"
    run_dir = OUT / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    record = {"run_id": run_id, "commit": commit}
    results["runs"][side] = record
    start = time.time()

    subprocess.run(["adb", "uninstall", APP_ID], check=False)
    install = adb("install", str(OUT / f"{side}.apk"), capture_output=True, text=True)
    print(install.stdout, install.stderr, flush=True)
    if "Success" not in install.stdout:
        sys.exit(f"adb install did not print Success for {side}")
    adb("logcat", "-c")

    if LINKS_ONLY:
        record["flow_start_utc"] = utc_now()
    maestro = subprocess.run(
        [
            "maestro", "test",
            "-e", f"VERIFY_PR={pr}",
            "-e", f"VERIFY_COMMIT={commit}",
            "-e", f"VERIFY_RUN_ID={run_id}",
            "--test-output-dir", str(run_dir),
            str(FLOW),
        ],
        # Screenshots from `takeScreenshot` may land in the working directory.
        cwd=run_dir,
        check=False,
    )
    if LINKS_ONLY:
        record["flow_end_utc"] = utc_now()
    record["maestro_exit"] = maestro.returncode
    time.sleep(SEND_WAIT_SECONDS)

    # Bytes, so a non-UTF-8 byte in the device log can't fail the step.
    raw = adb("logcat", "-d", capture_output=True).stdout
    logcat = raw.decode("utf-8", errors="replace")
    (run_dir / f"{run_id}.logcat").write_text(logcat, encoding="utf-8")
    record["logcat_run_id_lines"] = logcat.count(run_id)
    record["logcat_envelopes_sent"] = logcat.count("Envelope sent successfully")
    js_ids = logged_ids(BEFORE_SEND_EVENT_ID, logcat)
    native = native_events(logcat, js_ids)
    record["event_ids"] = js_ids + [event["event_id"] for event in native]
    # Only when there are some, so a run without them records what it did before.
    if native:
        record["native_event_ids"] = native
    if TRANSACTIONS:
        record["transaction_ids"] = logged_ids(BEFORE_SEND_TRANSACTION_ID, logcat)
    with (run_dir / "screencap.png").open("wb") as png:
        adb("exec-out", "screencap", "-p", stdout=png)
    # An all-black screenshot compresses to a few KB; a real one is much larger.
    record["screenshot_bytes"] = {
        p.name: p.stat().st_size for p in sorted(run_dir.rglob("*.png"))
    }
    results["timings"][f"run_{side}"] = round(time.time() - start)
    return maestro.returncode


def cmd_run(_args: argparse.Namespace) -> None:
    results = load()
    results["timings"]["emulator_boot"] = round(time.time() - results["marks"]["emulator_start"])
    failures = []
    for side in SIDES:
        if run_side(side, results) != 0:
            failures.append(f"the Maestro flow failed for {side}")
        # With transactions, each side needs one and error events are optional.
        # In links-only mode, which the workflow refuses with transactions,
        # neither is needed.
        record = results["runs"][side]
        if TRANSACTIONS:
            if not record["transaction_ids"]:
                failures.append(f"no 'Transaction beforeSend:' event id in the device log for {side}")
        elif not LINKS_ONLY and not record["event_ids"]:
            failures.append(f"no 'Event beforeSend:' event id in the device log for {side}")
        save(results)
    if failures:
        sys.exit("; ".join(failures))


def cmd_outputs(_args):
    """Writes each side's error ids, and transaction ids if collected, as job outputs, comma-separated lists."""
    runs = load()["runs"]
    with open(os.environ["GITHUB_OUTPUT"], "a") as fh:
        for side in SIDES:
            fh.write(f"{side}_event_ids={','.join(runs[side]['event_ids'])}\n")
            if not TRANSACTIONS:
                continue
            transaction_ids = runs[side]["transaction_ids"]
            if len(transaction_ids) > MAX_TRANSACTIONS:
                print(
                    f"{side}: {len(transaction_ids)} transaction ids, passing the first "
                    f"{MAX_TRANSACTIONS}; results.json has them all"
                )
            fh.write(f"{side}_transaction_ids={','.join(transaction_ids[:MAX_TRANSACTIONS])}\n")


def cmd_summary(_args: argparse.Namespace) -> None:
    results = load()
    marks = results["marks"]
    if "job_start" in marks:
        results["timings"]["job_total"] = round(time.time() - marks["job_start"])
        save(results)
    lines = [f"## verify-pr test run for #{os.environ['VERIFY_PR']}", ""]
    if LINKS_ONLY:
        # A side whose flow didn't start or finish has no time for it.
        lines += [
            "Links-only run: nothing was read back from Sentry. Each side's run id and flow time window:",
            "",
            "| side | verify.run_id | flow start (UTC) | flow end (UTC) |",
            "| --- | --- | --- | --- |",
        ]
        for side in SIDES:
            record = results["runs"].get(side, {})
            row = [record.get(key, "not recorded") for key in ("run_id", "flow_start_utc", "flow_end_utc")]
            lines.append(f"| {side} | {' | '.join(row)} |")
        lines.append("")
    lines += ["```json", json.dumps(results, indent=2), "```"]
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
    sub.add_parser("build").add_argument("side", choices=SIDES)
    commands = {
        "mark": cmd_mark, "disk": cmd_disk, "kvm": cmd_kvm, "flow": cmd_flow,
        "revert": cmd_revert, "restore": cmd_restore, "build": cmd_build,
        "check-bundles": cmd_check_bundles, "run": cmd_run, "outputs": cmd_outputs,
        "summary": cmd_summary,
    }
    for name, handler in commands.items():
        (sub.choices.get(name) or sub.add_parser(name)).set_defaults(handler=handler)
    args = parser.parse_args()
    args.handler(args)


if __name__ == "__main__":
    main()
