"""Ports of the runner's loopback, on the loopback of a test host (a container with its own network).

  sudo python3 -I .github/scripts/host-ports.py <container pid> <port>...

The install e2e scripts run the installer in a container that must have its own ports 80 and 443: some GitHub runners
listen on 443 themselves (127.0.0.2:443, the runner's outbound proxy). The release server and the registry stay on
the runner, and the installer reaches them as http://localhost:<port> as before: this listens on 127.0.0.1:<port> in
the container's network and passes each connection to 127.0.0.1:<port> of the runner. Returns once it listens; the
forwarding goes on in the background until the container is gone.
"""
import os
import socket
import sys
import threading
import time


def pump(src, dst):
    try:
        while data := src.recv(65536):
            dst.sendall(data)
        dst.shutdown(socket.SHUT_WR)
    except OSError:
        for s in (src, dst):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def forward(client, port):
    with client:
        try:
            upstream = socket.create_connection(('127.0.0.1', port))
        except OSError as e:
            print(f'host-ports: 127.0.0.1:{port} of the runner: {e}', file=sys.stderr, flush=True)
            return
        with upstream:
            back = threading.Thread(target=pump, args=(upstream, client), daemon=True)
            back.start()
            pump(client, upstream)
            back.join()


def serve(listener, port):
    while True:
        client, _ = listener.accept()
        threading.Thread(target=forward, args=(client, port), daemon=True).start()


pid, ports = sys.argv[1], [int(p) for p in sys.argv[2:]]
# A socket belongs to the network it was made in: listen in the container's, then connect from the runner's.
with open('/proc/self/ns/net') as runner, open(f'/proc/{pid}/ns/net') as box:
    os.setns(box.fileno(), os.CLONE_NEWNET)
    listeners = [(socket.create_server(('127.0.0.1', p), backlog=128), p) for p in ports]
    os.setns(runner.fileno(), os.CLONE_NEWNET)
if os.fork():
    os._exit(0)
os.setsid()
for x in listeners:
    threading.Thread(target=serve, args=x, daemon=True).start()
while os.path.exists(f'/proc/{pid}'):
    time.sleep(1)
