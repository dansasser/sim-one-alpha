"""Check recorded emulator evidence offline without running an app or opening sockets."""

import argparse
import hashlib
import json
from pathlib import Path
from zipfile import ZipFile

SCENARIOS = {"first", "second", "parallel-reader"}
HOSTS = {"WSL": "", "Windows": "win-"}
CHECKS = {
    "Android UI", "bad invitation denied", "enrolled", "replay denied",
    "bad app proof denied", "one of two sessions read over tsnet HTTPS",
    "grant revoked at SIM-ONE", "same peer denied", "Android UI confirmed",
}


def require(ok, description):
    if not ok:
        raise ValueError(description)


def verify(report, records=None):
    require(report["node"] == "pi-phone" and report["acceptance"] == "embedded-transport-pilot",
            "Unexpected acceptance criterion")
    require(report["result"] == "pass" and report["g7"] == "open", "Unexpected G7 status")
    remaining = {(host, name) for host in HOSTS for name in SCENARIOS}
    sessions, certificates = set(), set()
    for row in report["trials"]:
        host, name = row["host"], row["scenario"]
        require((host, name) in remaining, "Unexpected or repeated scenario")
        remaining.remove((host, name))
        for seen, key in [(sessions, "sessionDigest"), (certificates, "certificateDigest")]:
            value = bytes.fromhex(row[key])
            require(len(value) == 32 and value not in seen, "Missing or repeated " + key)
            seen.add(value)
        require(row["gatewayAfterRevoke"] == row["otherSession"] == 404, "Scope or revocation failed")
        if name == "parallel-reader":
            require(row.get("independentReaderAfterRevoke") == 200, "Second reader lost access")
        require(set(row["checks"]) == CHECKS, "Incomplete Android trial")
        if records:
            prefix = HOSTS[host]
            receipt = json.loads((records / f"{prefix}result{name}.json").read_text())
            require(row == dict(receipt, host=host), "Receipt differs from recorded evidence")
            lines = (records / f"{prefix}trial{name}.log").read_text().splitlines()
            events = [line for line in lines if line.startswith(
                ("Tapped Android", "shared sessions status", "Revoked listing status"))]
            require(events == ["Tapped Android connect", "shared sessions status 200",
                               "Revoked listing status 404", "shared sessions status 404"],
                    "Missing or out-of-order gateway events")
    require(not remaining, "Missing trial")


def check_apk(path):
    with ZipFile(path) as apk:
        require(apk.read("lib/x86_64/libsimnet.so").startswith(b"\x7fELF"), "Missing native library")
        require(b"<title>SIM-ONE Alpha</title>" in apk.read("assets/public/index.html"), "Wrong title")
        require(any(b"Connect SIM-ONE" in apk.read(name) for name in apk.namelist()
                    if name.startswith("assets/public/") and name.endswith(".js")), "Missing connect UI")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("--records", type=Path)
    parser.add_argument("--wsl-host", type=Path)
    parser.add_argument("--windows-host", type=Path)
    parser.add_argument("--windows-trials-apk", type=Path)
    args = parser.parse_args()
    report = json.loads(args.evidence.read_text())
    verify(report, args.records)
    print("Six distinct trial records verified")
    for path, key in [(args.wsl_host, "wslHostSha256"), (args.windows_host, "windowsHostSha256"),
                      (args.windows_trials_apk, "windowsTrialsApkSha256")]:
        if path:
            with path.open("rb") as stream:
                require(hashlib.file_digest(stream, "sha256").hexdigest() == report[key], key + " mismatch")
            print("Matched", key)
    if args.windows_trials_apk:
        check_apk(args.windows_trials_apk)
        print("Android entry screen and x86_64 library present")


if __name__ == "__main__":
    main()
