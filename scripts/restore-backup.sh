#!/bin/bash
# List, inspect or unpack an encrypted backup.
#
#   ./restore-backup.sh list
#   ./restore-backup.sh show    <file.age>
#   ./restore-backup.sh extract <file.age> <empty-dir>
#
# show and extract need the PRIVATE age key: AGE_KEY=<file>, default
# /etc/home-server/age.key (root only, so run those with sudo).
# Unpack to an empty folder first, then copy back what you need with the
# service stopped. For a database, also delete its old -wal and -shm files.
set -euo pipefail
umask 077

AGE_KEY="${AGE_KEY:-/etc/home-server/age.key}"

case "${1:-}" in
    list)
        ls -lh /data/backups/daily/*.age
        ;;
    show)
        age -d -i "$AGE_KEY" "${2:?file.age}" | tar tzvf -
        ;;
    extract)
        dest="${3:?empty target folder}"
        mkdir -p "$dest"
        [ -z "$(ls -A "$dest")" ] || { echo "Not empty: $dest" >&2; exit 1; }
        age -d -i "$AGE_KEY" "${2:?file.age}" | tar xzpf - -C "$dest"
        echo "Unpacked to $dest"
        ;;
    *)
        sed -n '2,12s/^# \{0,1\}//p' "$0"
        exit 1
        ;;
esac
