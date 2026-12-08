#!/usr/bin/env python3
"""
Zero-dependency POSIX PTY bridge for EasyRemote TmuxController.
Usage: python3 -u pty_bridge.py <cols> <rows> <cwd> <cmd> [args...]
Protocol:
  stdout -> JSON lines: {"t":"o","d":"<base64>"} | {"t":"e","code":<int>}
  stdin  <- JSON lines: {"t":"i","d":"<base64>"} | {"t":"r","cols":C,"rows":R} | {"t":"k","sig":<int>}
"""
import base64
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def clamp_int(val, lo, hi, default):
    try:
        n = int(val)
    except Exception:
        return default
    return max(lo, min(hi, n))


def set_winsize(fd, rows, cols):
    rows = clamp_int(rows, 4, 200, 30)
    cols = clamp_int(cols, 10, 500, 100)
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass


def emit_json(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def write_all(fd, data):
    view = memoryview(data)
    written = 0
    while written < len(view):
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                break
            written += n
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                select.select([], [fd], [], 0.05)
                continue
            break


def signal_child(pid, sig):
    try:
        os.killpg(pid, sig)
    except OSError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass


def decode_exit_status(status):
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 0


def main():
    if len(sys.argv) < 5:
        sys.stderr.write("Usage: pty_bridge.py <cols> <rows> <cwd> <cmd> [args...]\n")
        sys.exit(2)

    init_cols = clamp_int(sys.argv[1], 10, 500, 100)
    init_rows = clamp_int(sys.argv[2], 4, 200, 30)
    cwd = sys.argv[3]
    cmd = sys.argv[4]
    args = sys.argv[5:]

    pid, master_fd = pty.fork()
    if pid == 0:
        # Child process
        try:
            os.environ["TERM"] = "xterm-256color"
            os.environ["COLORTERM"] = "truecolor"
            if not os.environ.get("LANG"):
                os.environ["LANG"] = "en_US.UTF-8"
            if not os.environ.get("LC_ALL") and not os.environ.get("LC_CTYPE"):
                os.environ["LC_CTYPE"] = "UTF-8"

            target_cwd = cwd if cwd and os.path.isdir(cwd) else os.path.expanduser("~")
            try:
                os.chdir(target_cwd)
            except OSError:
                try:
                    os.chdir(os.path.expanduser("~"))
                except OSError:
                    pass

            set_winsize(sys.stdout.fileno(), init_rows, init_cols)
            os.execvp(cmd, [cmd, *args])
        except Exception as exc:
            sys.stderr.write(f"pty_bridge exec failed: {exc}\n")
            os._exit(127)

    # Parent process
    set_winsize(master_fd, init_rows, init_cols)
    fcntl.fcntl(master_fd, fcntl.F_SETFL, os.O_NONBLOCK)
    stdin_fd = sys.stdin.fileno()
    fcntl.fcntl(stdin_fd, fcntl.F_SETFL, os.O_NONBLOCK)

    stdin_buf = b""
    stdin_open = True
    stdin_eof_at = None
    eof_term_sent = False
    eof_kill_sent = False
    master_open = True
    exit_code = None

    while master_open:
        read_fds = [master_fd]
        if stdin_open:
            read_fds.append(stdin_fd)
        try:
            readable, _, _ = select.select(read_fds, [], [], 0.25)
        except InterruptedError:
            continue
        except ValueError:
            break

        if master_fd in readable:
            while True:
                try:
                    chunk = os.read(master_fd, 8192)
                except OSError as exc:
                    if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                        break
                    if exc.errno == errno.EIO:
                        master_open = False
                        break
                    master_open = False
                    break
                if not chunk:
                    master_open = False
                    break
                emit_json({"t": "o", "d": base64.b64encode(chunk).decode("ascii")})

        if stdin_open and stdin_fd in readable:
            while True:
                try:
                    raw = os.read(stdin_fd, 8192)
                except OSError as exc:
                    if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                        break
                    raw = b""
                if not raw:
                    stdin_open = False
                    stdin_eof_at = time.monotonic()
                    signal_child(pid, signal.SIGHUP)
                    break
                stdin_buf += raw

            while b"\n" in stdin_buf:
                line, stdin_buf = stdin_buf.split(b"\n", 1)
                text = line.decode("utf-8", errors="replace").strip()
                if not text:
                    continue
                try:
                    msg = json.loads(text)
                except Exception:
                    continue
                t = msg.get("t")
                if t == "i":
                    b64 = msg.get("d") or ""
                    try:
                        payload = base64.b64decode(b64)
                    except Exception:
                        payload = b""
                    if payload:
                        write_all(master_fd, payload)
                elif t == "r":
                    set_winsize(master_fd, msg.get("rows", init_rows), msg.get("cols", init_cols))
                    signal_child(pid, signal.SIGWINCH)
                elif t == "k":
                    sig = clamp_int(msg.get("sig", 15), 1, 31, signal.SIGTERM)
                    signal_child(pid, sig)

        if stdin_eof_at is not None and exit_code is None:
            elapsed = time.monotonic() - stdin_eof_at
            if not eof_term_sent and elapsed >= 1.0:
                eof_term_sent = True
                signal_child(pid, signal.SIGTERM)
            elif not eof_kill_sent and elapsed >= 2.0:
                eof_kill_sent = True
                signal_child(pid, signal.SIGKILL)

        if exit_code is None:
            try:
                wpid, status = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    exit_code = decode_exit_status(status)
                    # Drain any remaining bytes from master_fd
                    for _ in range(16):
                        try:
                            rem = os.read(master_fd, 8192)
                            if not rem:
                                break
                            emit_json({"t": "o", "d": base64.b64encode(rem).decode("ascii")})
                        except OSError:
                            break
                    master_open = False
            except ChildProcessError:
                if exit_code is None:
                    exit_code = 0
                master_open = False

    if exit_code is None:
        try:
            _, status = os.waitpid(pid, 0)
            exit_code = decode_exit_status(status)
        except ChildProcessError:
            exit_code = 0

    try:
        os.close(master_fd)
    except OSError:
        pass

    emit_json({"t": "e", "code": exit_code})


if __name__ == "__main__":
    main()
