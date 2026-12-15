#!/usr/bin/env bash
# Keeps the server alive: Node can abort under PRoot when Android suspends it.
cd /root/muse-gate || exit 1
trap 'kill $N 2>/dev/null; exit 0' TERM INT
while :; do node /root/muse-gate/server.js & N=$!; wait $N; echo "[run] server exited, restarting"; sleep 2; done
