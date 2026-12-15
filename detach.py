#!/usr/bin/env python3
"""Double-fork detach for the CV raid watcher. Vendored so this project
does not depend on laptop_detach.py or tg-deal-alert/detach.py.

Usage:
  python3 detach.py <name> <workdir> <logfile> <command...>
"""
import os
import sys

if len(sys.argv) < 5:
    print(f"Usage: {sys.argv[0]} <name> <workdir> <logfile> <command...>", file=sys.stderr)
    sys.exit(1)

workdir = os.path.abspath(sys.argv[2])
logfile = os.path.abspath(sys.argv[3])
cmd = sys.argv[4:]

pid1 = os.fork()
if pid1 > 0:
    sys.exit(0)

os.setsid()

pid2 = os.fork()
if pid2 > 0:
    sys.exit(0)

os.chdir(workdir)
os.environ["HOME"] = os.environ.get("HOME", "/root")

os.makedirs(os.path.dirname(logfile) or ".", exist_ok=True)
fd_log = os.open(logfile, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
fd_null = os.open("/dev/null", os.O_RDONLY)

os.dup2(fd_null, 0)
os.dup2(fd_log, 1)
os.dup2(fd_log, 2)

for fd in (fd_null, fd_log):
    os.close(fd)

os.execvpe(cmd[0], cmd, os.environ)
