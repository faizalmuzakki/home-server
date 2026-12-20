#!/bin/bash
# Daily encrypted backup of the data that exists only on this server:
# the expense tracker, the Discord bot, and the .env files.
#
# One file per run: /data/backups/daily/home-server-<stamp>.tar.gz.age
# Runs as the normal user, not root. Encrypts with the age PUBLIC key only;
# the private key is needed only to restore (see restore-backup.sh).
#
# Config: scripts/.env.backup (see .env.backup.example).
# Schedule: scripts/install-backup-timer.sh

set -euo pipefail
umask 077
[ "$(id -u)" -ne 0 ] || { echo "Run as the normal user, not root." >&2; exit 1; }

REPO_DIR="${REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BACKUP_DIR="${BACKUP_DIR:-/data/backups/daily}"
CONFIG="${BACKUP_CONFIG:-$REPO_DIR/scripts/.env.backup}"
KEEP=14
# A run right after boot can be faster than the network.
RETRY=(--retry 5 --retry-delay 20 --retry-all-errors)

log() { echo "[$(date '+%F %T')] $*"; }

notify() { # title, text, colour
    [ -n "${DISCORD_WEBHOOK_URL:-}" ] || return 0
    jq -nc --arg t "$1" --arg d "$2" --argjson c "$3" '{embeds:[{title:$t,description:$d,color:$c}]}' |
        curl -sf -m 200 "${RETRY[@]}" -H 'Content-Type: application/json' -d @- \
            -K <(printf 'url = "%s"\n' "$DISCORD_WEBHOOK_URL") >/dev/null || log "Discord message failed"
}

STEP="start"
STAGE=""
OUT=""
finish() {
    local rc=$?
    [ -n "$STAGE" ] && rm -rf "$STAGE"
    [ -n "$OUT" ] && rm -f "$OUT.part"
    if [ $rc -ne 0 ]; then
        log "FAILED at: $STEP (exit $rc)"
        notify "Backup failed" "Step: $STEP. See: journalctl --user -u home-server-backup" 15158332
    fi
}
trap finish EXIT

STEP="read config"
# Default: the Discord address the deploy webhook already uses. Read first, so a
# broken config can still be reported.
DEFAULT_DISCORD="$(sed -n 's/^DISCORD_WEBHOOK_URL=//p' "$REPO_DIR/webhook/.env" 2>/dev/null | tail -1 | tr -d "\"'")" || true
DISCORD_WEBHOOK_URL="$DEFAULT_DISCORD"
# shellcheck disable=SC1090
source "$CONFIG"
: "${DISCORD_WEBHOOK_URL:=$DEFAULT_DISCORD}"
: "${AGE_RECIPIENT:?AGE_RECIPIENT is not set in $CONFIG}"

STEP="prepare $BACKUP_DIR"
mkdir -p "$BACKUP_DIR"
exec 9>"$BACKUP_DIR/.lock"
flock -n 9 || { STEP="another backup is running"; exit 1; }
rm -rf "$BACKUP_DIR"/.stage.* "$BACKUP_DIR"/*.part # left by a power cut
STAGE="$(mktemp -d "$BACKUP_DIR/.stage.XXXXXX")"

# A plain copy of a live SQLite file can be torn, so use SQLite's own backup.
copy_db() { # source, destination
    STEP="database $1"
    mkdir -p "$(dirname "$STAGE/$2")"
    python3 - "$REPO_DIR/$1" "$STAGE/$2" <<'PY'
import pathlib, sqlite3, sys
src = sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True, timeout=30)
dst = sqlite3.connect(sys.argv[2])
src.backup(dst)
dst.execute("PRAGMA journal_mode=DELETE")
result = dst.execute("PRAGMA integrity_check").fetchone()[0]
tables = dst.execute("SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0]
dst.close()
if result != "ok" or not tables:
    sys.exit(f"bad copy: integrity={result}, tables={tables}")
PY
}

copy_dir() { # source, destination
    STEP="folder $1"
    mkdir -p "$(dirname "$STAGE/$2")"
    cp -a "$REPO_DIR/$1" "$STAGE/$2"
}

log "Backup started"
copy_db  expense-tracker/api/data/expenses.db   expense-tracker/api/data/expenses.db
copy_dir expense-tracker/api/data/uploads       expense-tracker/api/data/uploads
copy_dir expense-tracker/whatsapp-bot/auth_info expense-tracker/whatsapp-bot/auth_info
copy_db  palu-gada-bot/data/bot.db              palu-gada-bot/data/bot.db

STEP=".env files"
(cd "$REPO_DIR" && find . -maxdepth 2 -type f \( -name .env -o -name .env.backup \) -print0 |
    xargs -0 -r cp --parents -p -t "$STAGE")

STEP="pack and encrypt"
OUT="$BACKUP_DIR/home-server-$(date +%Y%m%d-%H%M%S).tar.gz.age"
tar czf - -C "$STAGE" . | age -r "$AGE_RECIPIENT" >"$OUT.part"
mv "$OUT.part" "$OUT"
SIZE="$(du -h "$OUT" | cut -f1)"
log "Written: $OUT ($SIZE)"

# Keep by count, not by age: if backups stop, the last good ones stay.
STEP="remove old backups"
find "$BACKUP_DIR" -maxdepth 1 -name 'home-server-*.tar.gz.age' | sort | head -n -"$KEEP" | xargs -r rm --

STEP="copy to R2"
if [ -n "${R2_BUCKET_URL:-}" ]; then
    r2() {
        curl -sf --aws-sigv4 "aws:amz:auto:s3" \
            -K <(printf 'user = "%s:%s"\n' "$R2_ACCESS_KEY_ID" "$R2_SECRET_ACCESS_KEY") "$@"
    }
    r2_size() { r2 -m 60 -I "$1" | tr -d '\r' | awk 'tolower($1)=="content-length:"{print $2}'; }
    # Every kept file, not only today's: a failed upload is made up the next day.
    for f in "$BACKUP_DIR"/home-server-*.tar.gz.age; do
        url="${R2_BUCKET_URL%/}/$(basename "$f")"
        size="$(stat -c %s "$f")"
        [ "$(r2_size "$url" || true)" = "$size" ] && continue
        r2 -m 3600 "${RETRY[@]}" -T "$f" "$url" >/dev/null
        there="$(r2_size "$url")"
        [ "$there" = "$size" ] || { STEP="R2 size check (here $size, there ${there:-none})"; exit 1; }
        log "Copied to R2: $(basename "$f")"
    done
    OFFSITE="yes"
else
    log "R2 not configured, local copy only"
    OFFSITE="NO"
fi

# Sunday sign of life, so silence is noticed.
if [ "$(date +%u)" = 7 ]; then
    COUNT="$(find "$BACKUP_DIR" -maxdepth 1 -name 'home-server-*.tar.gz.age' | wc -l)"
    notify "Backups OK" "$COUNT kept here, newest $SIZE, offsite copy: $OFFSITE" 3066993
fi
STEP="done"
log "Backup complete"
