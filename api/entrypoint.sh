#!/bin/sh
set -e

# Volumes created by older versions of this image are owned by root. Hand them to
# the unprivileged user before dropping to it, or existing stats would be read-only.
if [ "$(id -u)" = "0" ]; then
  chown -R node:node "${DATA_DIR:-/data}"
  exec su-exec node "$@"
fi

exec "$@"
