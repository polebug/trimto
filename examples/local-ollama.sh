#!/bin/sh
# macOS only. Use an already installed local model with a dedicated server.
set -eu
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT INT TERM
/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)
  (allow network-outbound (remote ip "localhost:*"))
  (allow network-bind network-inbound (local ip "localhost:*"))' \
  /usr/bin/env -i PATH=/usr/bin:/bin HOME="$work" OLLAMA_MODELS="$HOME/.ollama/models" \
  OLLAMA_HOST=127.0.0.1:42482 OLLAMA_NO_CLOUD=1 OLLAMA_NOPRUNE=1 OLLAMA_CONTEXT_LENGTH=32768 \
  /Applications/Ollama.app/Contents/Resources/ollama serve
