# Sends key presses to a background Claude session: opens `claude attach <id>` in a terminal
# (a pty), waits until its screen is drawn, writes the keys, waits until it is quiet, and closes
# the attach. The session keeps running. Node has no pty, Python's standard library has one.
#   python3 -I pty-keys.py <claude command> <short id>      keys as a JSON list of strings on stdin
import fcntl, json, os, pty, select, signal, struct, sys, termios, time

claude, sid = sys.argv[1], sys.argv[2]
steps = json.load(sys.stdin)

pid, fd = pty.fork()
if pid == 0:
    os.execvp(claude, [claude, 'attach', sid])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 160, 0, 0))


def drain(quiet, limit):
    """Read until nothing came for `quiet` seconds, or `limit` seconds passed."""
    end = time.time() + limit
    last = time.time()
    got = b''
    while time.time() < end and time.time() - last < quiet:
        ready, _, _ = select.select([fd], [], [], 0.05)
        if not ready:
            continue
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        got += data
        last = time.time()
    return got


def close():
    """End the attach. The pty is closed first: a session that still draws (a spinner) fills the pty buffer once nobody
    reads, and its attach then blocks on a write and never handles SIGTERM. A closed pty fails that write. KILL after 3 s."""
    os.close(fd)
    os.kill(pid, signal.SIGTERM)
    end = time.time() + 3
    while time.time() < end:
        if os.waitpid(pid, os.WNOHANG)[0]:
            return
        time.sleep(0.05)
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)


# An attach that prints nothing is an attach that failed: say so instead of typing into the void.
if not drain(0.6, 8):
    close()
    sys.exit('claude attach drew no screen')
for step in steps:
    os.write(fd, step.encode())
    drain(0.2, 1)
drain(0.4, 1.5)
close()
