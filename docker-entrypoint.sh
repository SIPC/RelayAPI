#!/bin/sh
# Starts as root only to make the data directory usable, then runs the app as the
# unprivileged APP_USER. A freshly created bind mount is owned by root (mode 755), which
# the app user cannot write to; Docker ignores the chown in the Dockerfile for mounts.
#
# Only the data directory itself is chowned, and only when the app user cannot already
# use it. Existing files are never chowned, chmodded or overwritten. If the directory
# or an existing top-level file still cannot be used afterwards, startup stops here.
set -eu

APP_USER=nextjs
DATA_DIR="${DATA_DIR:-/app/data}"

fail() {
  echo "relay-entrypoint: $*" >&2
  exit 1
}

# Run a command as the app user (the current user when already unprivileged).
as_app() {
  if [ "$(id -u)" = 0 ]; then
    su-exec "$APP_USER" "$@"
  else
    "$@"
  fi
}

if [ "$(id -u)" = 0 ]; then
  mkdir -p "$DATA_DIR"
  if ! as_app test -d "$DATA_DIR" || ! as_app test -w "$DATA_DIR" || ! as_app test -x "$DATA_DIR"; then
    echo "relay-entrypoint: $DATA_DIR is not writable by $APP_USER; taking ownership of the directory only" >&2
    chown "$APP_USER" "$DATA_DIR" ||
      fail "cannot chown $DATA_DIR (read-only or unsupported mount?). Fix its owner to uid $(id -u "$APP_USER") on the host."
  fi
fi

as_app test -w "$DATA_DIR" && as_app test -x "$DATA_DIR" ||
  fail "$DATA_DIR is not writable by $(id -un) (uid $(id -u)). Make it writable by that user on the host."

# Existing top-level files (keys, sqlite databases) must stay usable by the app user.
for f in "$DATA_DIR"/* "$DATA_DIR"/.[!.]*; do
  [ -f "$f" ] || continue
  as_app test -r "$f" && as_app test -w "$f" ||
    fail "existing file $f is not readable and writable by the app user; refusing to start. It is left untouched; fix its owner on the host."
done

if [ "$(id -u)" = 0 ]; then
  exec su-exec "$APP_USER" "$@"
fi
exec "$@"
