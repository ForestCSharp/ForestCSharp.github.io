#!/usr/bin/env sh

set -eu

host="${HOST:-127.0.0.1}"
start_port="${PORT:-8000}"

cd "$(dirname "$0")"

port="$(python3 - "$host" "$start_port" <<'PY'
import errno
import socket
import sys

k_max_port_attempts = 100

host = sys.argv[1]
start_port = int(sys.argv[2])

for port in range(start_port, start_port + k_max_port_attempts):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe_socket:
        try:
            probe_socket.bind((host, port))
        except OSError as error:
            if error.errno == errno.EADDRINUSE:
                continue
            raise

        print(port)
        break
else:
    raise SystemExit(f"No available port found from {start_port} to {start_port + k_max_port_attempts - 1}")
PY
)"

if [ "$port" != "$start_port" ]; then
	echo "Port ${start_port} is in use; using ${port} instead."
fi

url="http://${host}:${port}/"

echo "Serving site at ${url}"

if command -v open >/dev/null 2>&1; then
	open "$url"
elif command -v xdg-open >/dev/null 2>&1; then
	xdg-open "$url" >/dev/null 2>&1 &
elif command -v start >/dev/null 2>&1; then
	start "$url"
else
	echo "Open ${url} in your browser."
fi

python3 -m http.server "$port" --bind "$host"
