"""Run on the Mac. While connected, the remote account can request mic audio."""
import os
import secrets
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import time


def record(conn):
    print("Recording for remote Whisper", flush=True)
    with subprocess.Popen([
        "sox", "-q", "--buffer", "1024", "-d", "-r", "16000", "-c", "1",
        "-e", "floating-point", "-b", "32", "-L", "-t", "raw", "-"
    ], stdout=subprocess.PIPE) as mic:
        try:
            deadline = time.monotonic() + 125
            while time.monotonic() < deadline:
                ready, _, _ = select.select([conn, mic.stdout], [], [], 1)
                if conn in ready:
                    break
                if mic.stdout in ready:
                    data = os.read(mic.stdout.fileno(), 4096)
                    if not data:
                        print("Check Terminal microphone permission and the default input.")
                        break
                    conn.sendall(data)
        except ConnectionError:
            pass
        finally:
            mic.terminate()
            try:
                mic.wait(timeout=2)
            except subprocess.TimeoutExpired:
                mic.kill()
            print("Microphone off", flush=True)


def main(host):
    if not shutil.which("sox"):
        sys.exit("Install SoX first with brew install sox")
    # A fresh path avoids stale socket files after an interrupted SSH session.
    name = "mic-" + secrets.token_hex(8)
    directory = "/home/michael/.cache/opencode/whisper/forward"
    remote = directory + "/" + name
    with tempfile.TemporaryDirectory(dir="/tmp") as folder, socket.socket(socket.AF_UNIX) as server:
        local = folder + "/mic"
        server.bind(local)
        server.listen(1)
        server.settimeout(1)
        command = (
            f"cd {directory} && ln -sfn {name} mic.sock || exit 1; "
            f"trap 'unlink {name}' EXIT; "
            "echo 'Connected. Remote processes under your account can activate the mic. Ctrl-C disconnects.'; "
            "cat >/dev/null"
        )
        with subprocess.Popen([
            "ssh", "-T", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15",
            "-R", remote + ":" + local, "--", host, command
        ], stdin=subprocess.PIPE) as tunnel:
            try:
                while tunnel.poll() is None:
                    try:
                        conn, _ = server.accept()
                    except socket.timeout:
                        continue
                    with conn:
                        record(conn)
            finally:
                tunnel.stdin.close()
                try:
                    tunnel.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    tunnel.terminate()


if __name__ == "__main__":
    try:
        main(sys.argv[1] if len(sys.argv) > 1 else "bugatti")
    except KeyboardInterrupt:
        pass
