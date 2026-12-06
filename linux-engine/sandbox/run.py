#!/usr/bin/env python3
"""Runs one command for Viora inside the sandbox.

Reads the command from VIORA_CMD, applies resource limits, runs it with bash,
then writes CPU time and peak memory to $VIORA_META/usage.json. The engine
charges credits from its own wall-clock measurement, so this file is only
informational and a command that forges it gains nothing.
"""
import json, os, resource, signal, subprocess, sys, time

cmd = os.environ.pop("VIORA_CMD", "")
meta = os.environ.pop("VIORA_META", "")
cwd = os.environ.pop("VIORA_CWD", "")
if cwd:
    try:
        os.chdir(cwd)
    except OSError:
        sys.stderr.write("viora: folder does not exist: " + cwd + "\n")
        sys.exit(2)
limits = {
    resource.RLIMIT_CPU: int(os.environ.pop("VIORA_CPU_SECONDS", "120")),
    resource.RLIMIT_FSIZE: int(os.environ.pop("VIORA_FSIZE_MB", "256")) * 1024 * 1024,
    resource.RLIMIT_NPROC: int(os.environ.pop("VIORA_NPROC", "256")),
    resource.RLIMIT_NOFILE: 1024,
    resource.RLIMIT_CORE: 0,
}

def apply_limits():
    os.setsid()
    for key, value in limits.items():
        try:
            resource.setrlimit(key, (value, value))
        except (ValueError, OSError):
            pass

started = time.time()
proc = subprocess.Popen(["bash", "--noprofile", "--norc", "-c", cmd], preexec_fn=apply_limits)

def forward(signum, _frame):
    try:
        os.killpg(proc.pid, signum)
    except OSError:
        pass

for sig in (signal.SIGTERM, signal.SIGINT):
    signal.signal(sig, forward)
code = proc.wait()
usage = resource.getrusage(resource.RUSAGE_CHILDREN)
if meta:
    try:
        with open(os.path.join(meta, "usage.json"), "w") as handle:
            json.dump({"cpuMs": int((usage.ru_utime + usage.ru_stime) * 1000), "maxRssKb": usage.ru_maxrss, "wallMs": int((time.time() - started) * 1000)}, handle)
    except OSError:
        pass
sys.exit(code if code >= 0 else 128 - code)
