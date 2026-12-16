# Runs a command on a pseudo-terminal, as a person's shell would: stdin goes to
# the terminal's keyboard, and what the terminal shows comes out on stdout.
# Exits with the command's exit code. Usage: python3 -I tests/pty.py <command...>
import fcntl
import os
import pty
import select
import struct
import sys
import termios

pid, terminal = pty.fork()
if pid == 0:
    # Wide enough that no prompt wraps.
    fcntl.ioctl(sys.stdin.fileno(), termios.TIOCSWINSZ, struct.pack("HHHH", 50, 200, 0, 0))
    os.execvp(sys.argv[1], sys.argv[1:])

keyboard = sys.stdin.fileno()
sources = [terminal, keyboard]
while True:
    ready, _, _ = select.select(sources, [], [])
    if keyboard in ready:
        typed = os.read(keyboard, 4096)
        if typed:
            os.write(terminal, typed)
        else:
            sources.remove(keyboard)
    if terminal in ready:
        try:
            shown = os.read(terminal, 4096)
        except OSError:
            shown = b""
        if not shown:
            break
        os.write(sys.stdout.fileno(), shown)

_, status = os.waitpid(pid, 0)
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))
