#!/bin/sh
# Who Allod runs as in the container:
# - started as root with PUID (and PGID): as that user, so what it writes is yours;
# - started as root without: as root; files it adds to a folder read in place then take that
#   folder's owner and group (each user's folder stays theirs, whatever their uid);
# - started as any other user (the image's default uid 1000, or `user:` in compose): as that user.
# Groups given with `group_add` are kept, and UMASK (say 002) makes new files group-writable:
# a service account then shares folders with their owners through a group.
set -e
umask "${UMASK:-022}"
if [ "$(id -u)" = "0" ] && [ -n "${PUID:-}" ]; then
  gid="${PGID:-$PUID}"
  # Allod's own folders must belong to that user; your mounted photos are left as they are.
  for dir in /data /config; do
    if [ -d "$dir" ] && [ "$(stat -c %u "$dir")" != "$PUID" ]; then chown -R "$PUID:$gid" "$dir"; fi
  done
  # The groups from `group_add`, without root's own.
  extra=$(id -G | tr ' ' '\n' | grep -vx 0 | grep -vx "$gid" | paste -sd, -)
  exec setpriv --reuid="$PUID" --regid="$gid" --groups="$gid${extra:+,$extra}" -- "$@"
fi
if [ "$(id -u)" != "0" ] && [ -n "${PUID:-}" ] && [ "$(id -u)" != "$PUID" ]; then
  echo "PUID=$PUID is ignored: the container runs as uid $(id -u). Start it as root (user: \"0:0\") for PUID to work." >&2
fi
exec "$@"
