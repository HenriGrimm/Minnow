"""Run `splash serve` for as long as Minnow is there to use it.

Splash does not watch its parent, so a Minnow that is killed would leave a server
holding tens of gigabytes. This holds Minnow's end of a pipe as stdin: a line, or
the end of the file when Minnow dies for any reason, stops the server the way
Ctrl+C does. A signal to this process is passed on the same way.

    python3 -I -B -c SOURCE LAUNCHER [splash arguments...]
"""

import os
import signal
import subprocess
import sys
import threading

# Splash finishes a stop within its --shutdown-timeout plus 15 s for the engine.
STOP_SECONDS = 20


def main():
    # A session of its own, so that a signal to Minnow's process group reaches
    # only this process, and the engine is stopped once, by its server.
    server = subprocess.Popen(
        [sys.executable, "-s", "-B", "-u", *sys.argv[1:]],
        stdin=subprocess.DEVNULL,
        start_new_session=True,
    )
    stopping = threading.Lock()

    def kill_group():
        try:
            os.killpg(server.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    def stop(*_):
        if not stopping.acquire(blocking=False):
            return
        try:
            server.send_signal(signal.SIGTERM)
        except ProcessLookupError:
            return
        timer = threading.Timer(STOP_SECONDS, kill_group)
        timer.daemon = True
        timer.start()

    def watch():
        try:
            os.read(0, 1)
        except OSError:
            pass
        stop()

    for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(number, stop)
    threading.Thread(target=watch, daemon=True).start()
    while True:
        try:
            code = server.wait()
            break
        except InterruptedError:
            continue
    # The engine is in the server's group. Nothing of it may outlive the server.
    kill_group()
    return code if code >= 0 else 128 - code


sys.exit(main())
