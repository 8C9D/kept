#!/bin/zsh
# A throwaway local Postgres holding a restore of a Kept backup, so the
# refresh can read what Kept holds without connecting to production.
#
#   scratch-db.sh start [dump]   restore the newest dump (or the one named)
#   scratch-db.sh url            print the scratch database URL
#   scratch-db.sh stop           stop the cluster and delete its files
#
# The cluster lives in ~/.kept/refresh/pg-scratch (mode 700, outside the
# repository): it holds real records. It listens on localhost only.
set -euo pipefail

# Postgres 17 tools: they read dumps written by pg_dump 16 and 17 alike.
PG_BIN=${KEPT_PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}
ROOT=${KEPT_REFRESH_DIR:-$HOME/.kept/refresh}
DATA=$ROOT/pg-scratch
PORT=${KEPT_SCRATCH_PORT:-5441}
DUMPS=${KEPT_BACKUP_DIR:-$HOME/.kept/backups}/pg
DB=kept_scratch
URL="postgres://kept@localhost:$PORT/$DB"

case "${1:-}" in
  start)
    dump=${2:-}
    if [[ -z $dump ]]; then
      # Dump names carry a UTC timestamp, so the last name is the newest.
      dump=$(print -l $DUMPS/kept-2*.dump(N) | sort | tail -1)
    fi
    [[ -n $dump && -f $dump ]] || { print -u2 "No dump found under $DUMPS."; exit 1; }
    if [[ -d $DATA ]]; then
      print -u2 "$DATA already exists. Run 'scratch-db.sh stop' first."; exit 1
    fi
    mkdir -p -m 700 $ROOT
    $PG_BIN/initdb -D $DATA -U kept --auth=trust -E UTF8 >/dev/null
    $PG_BIN/pg_ctl -D $DATA -o "-p $PORT -c listen_addresses=localhost" \
      -l $DATA/server.log -w start >/dev/null
    $PG_BIN/createdb -h localhost -p $PORT -U kept $DB
    $PG_BIN/pg_restore -h localhost -p $PORT -U kept --no-owner --no-acl \
      --exit-on-error -d $DB $dump
    print "Restored ${dump:t} into $URL"
    # pg_restore exiting 0 is not evidence: show what arrived.
    $PG_BIN/psql -h localhost -p $PORT -U kept -d $DB -At -F '  ' -c "
      select 'users', count(*) from users
      union all select 'receipts', count(*) from receipts
      union all select 'receipt_images', count(*) from receipt_images"
    $PG_BIN/psql -h localhost -p $PORT -U kept -d $DB -At -c \
      "select 'newest receipt row written: ' || max(created_at)::date from receipts"
    ;;
  url)
    print $URL
    ;;
  stop)
    if [[ -d $DATA ]]; then
      $PG_BIN/pg_ctl -D $DATA -m fast -w stop >/dev/null 2>&1 || true
      rm -rf $DATA
      print "Scratch cluster removed."
    else
      print "No scratch cluster."
    fi
    ;;
  *)
    print -u2 "usage: scratch-db.sh start [dump] | url | stop"; exit 2
    ;;
esac
