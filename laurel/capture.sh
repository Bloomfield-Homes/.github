#!/bin/bash -p
# Captures PR evidence inside Laurel's job: starts the Lots app from staging and from Laurel's branch with fake data,
# takes the pictures and example files the evidence block asks for, and compares them. laurel.yml runs it as root.
#
#   capture.sh install SCRIPTS API FRONT_END RUNNER_USER   before any agent: root-owned copies of these scripts and staging
#   capture.sh settings < FILE                             keeps the database settings where only root reads them
#   capture.sh run api|fe WORKSPACE BLOCK_FILE SECONDS     one capture; the argument names the repo Laurel changed
#   capture.sh stop                                        ends every process branch code left, and forgets the settings
#
# `run` exits 0 once it has a result and writes it to state/: outcome (ok, failed or setup), error, timings and out/,
# the folder to publish. "failed" is something Laurel may be able to fix. "setup" is not.
#
# Branch code runs only as laurelcheck, with the job's own database login and no other secret. It can write only under
# WORK. Everything that leaves WORK goes through evidence.js, after every laurelcheck process is gone.
# Needs laurel/check-setup.sh first, which makes that user and closes the runner's folders to it.
#
# Commands are spelled out with full paths, never run from a variable, so branch code cannot swap one through PATH
# and judge-guard can read this script.
set -euo pipefail
set +x

readonly ROOT=/opt/laurel-capture
readonly STATE=$ROOT/state
readonly WORK=/var/lib/laurel-check/evidence
readonly SYSTEM_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
readonly LIMIT_SECONDS=1200
readonly REDIS_PORT=6390
readonly MAX_FILE_KB=524288
readonly CGROUP=/sys/fs/cgroup
readonly SETTINGS="LOTS_FAKE_DB_SERVER DEV_DB_HOST DEV_DB_PORT DEV_DB_USERNAME DEV_DB_PASSWORD GOTENBERG_ENDPOINT LAUREL_EVIDENCE_DB LAUREL_EVIDENCE_DB_STAGING"

die() { echo "capture: $1" >&2; exit 1; }
usage() { echo "usage: capture.sh install SCRIPTS API FRONT_END RUNNER_USER | settings | run api|fe WORKSPACE BLOCK_FILE SECONDS | stop" >&2; exit 2; }

# ---- Run as laurelcheck. Only run() below starts these, from the root-owned copy. ----

inner() {
  local stage="$1" label="${2:-}" api="${3:-}" fe="${4:-}" app
  # runuser sets HOME to the user's own home, which earlier checks could write to.
  export HOME="${STAGE_HOME:-/nonexistent}"
  ulimit -f "$MAX_FILE_KB"
  if [ "$stage" = gems ]; then
    cd "$api" && bundle install --jobs 2 --retry 3
  elif [ "$stage" = packages ]; then
    cd "$fe" && yarn install --immutable
  elif [ "$stage" = start ]; then
    redis-server --port "$REDIS_PORT" --bind 127.0.0.1 --save '' --appendonly no --maxmemory 128mb \
      --dir "$TMPDIR" --daemonize yes >/dev/null
    cd "$api"
    bin/verify-stack --external --frontend "$fe" | tee "$HOME/stack-$label"
  elif [ "$stage" = shoot ]; then
    app="$(sed -n 's/^APP //p' "$HOME/stack-$label" | head -n 1)"
    [[ "$app" =~ ^http://localhost:[0-9]+$ ]] || { echo "the app printed no address"; exit 1; }
    /opt/laurel-tools/bin/ruby /opt/laurel-capture/api/bin/pr-evidence capture "$label" "$app" "$OUT_DIR" < "$STATE/block.md"
  elif [ "$stage" = compare ]; then
    /opt/laurel-tools/bin/ruby /opt/laurel-capture/api/bin/pr-evidence compare "$OUT_DIR"
  else
    exit 2
  fi
}

# ---- Run as root. ----

# The settings travel in the environment, because any process can read another's arguments.
as_check() { (cd "$WORK" && exec /usr/sbin/runuser -u laurelcheck -- "$@"); }

# Returns only when no laurelcheck process is left, and ends the script otherwise. Root works under WORK only after it.
# The runner has no CAP_KILL, so only laurelcheck can end its own processes. Repeats in case one was forking.
kill_check_user() {
  local _ status
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    status=0
    /usr/bin/pgrep -u laurelcheck >/dev/null || status=$?
    # 1 means none was found. Anything higher means pgrep itself failed, which proves nothing.
    if [ "$status" = 1 ]; then return 0; fi
    /usr/sbin/runuser -u laurelcheck -- /usr/bin/pkill -KILL -u laurelcheck || true
    sleep 0.2
  done
  die "laurelcheck processes survived the kill"
}

# Makes a folder for laurelcheck. Only for a path whose parent root owns.
new_dir() { install -d -m 700 -o laurelcheck -g laurelcheck "$1"; }

# Copies a source tree as laurelcheck. node_modules stays, so a second capture does not install again.
copy_tree() {
  local from="$1" to="$WORK/$2"
  as_check find "$to" -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +
  tar -C "$from" --exclude=./.git --exclude=./.laurel --exclude=node_modules -cf - . | as_check tar -C "$to" -xf -
}

# Keeps the highest memory use it reads, in MB, without the file cache that Linux can free at any time. stage() calls it
# every 0.5 seconds, so a shorter peak can be missed.
NEEDED_PEAK=0
note_memory() {
  local key value needed
  if [ ! -r "$CGROUP/memory.current" ] || [ ! -r "$CGROUP/memory.stat" ]; then return 0; fi
  needed="$(cat "$CGROUP/memory.current")"
  while read -r key value; do
    if [ "$key" = inactive_file ] || [ "$key" = active_file ] || [ "$key" = slab_reclaimable ]; then
      needed=$((needed - value))
    fi
  done <"$CGROUP/memory.stat"
  needed=$((needed / 1048576))
  if [ "$needed" -gt "$NEEDED_PEAK" ]; then NEEDED_PEAK=$needed; fi
}

# Runs one stage as laurelcheck until it ends or the time is up. Its output goes to a log, never straight to the job.
# Nothing it started is left, except the app after a successful start, which shoot needs.
stage() {
  local name="$1" pid status=0 began=$SECONDS
  LOG="$STATE/$1${2:+-$2}.log"
  as_check /bin/bash -p /opt/laurel-capture/capture.sh inner "$@" >"$LOG" 2>&1 </dev/null &
  pid=$!
  while [ -d "/proc/$pid" ]; do
    if [ "$SECONDS" -ge "$DEADLINE" ]; then
      kill_check_user
      wait "$pid" 2>/dev/null || true
      echo "ran out of time" >>"$LOG"
      status=124
      break
    fi
    note_memory
    sleep 0.5
  done
  if [ "$status" = 0 ]; then wait "$pid" || status=$?; fi
  if [ "$name" != start ] || [ "$status" != 0 ]; then kill_check_user; fi
  echo "$name${2:+ $2}: $((SECONDS - began))s, exit $status" | tee -a "$STATE/timings"
  return "$status"
}

# Home, browser and output folders no earlier stage has seen. They sit in a new folder that root owns, and old ones are
# left alone, so root never removes or makes anything inside a folder laurelcheck can change.
use_home() {
  local dir
  kill_check_user
  dir="$(mktemp -d "$WORK/stage-$1.XXXXXX")"
  chmod 755 "$dir"
  new_dir "$dir/home"
  new_dir "$dir/browser"
  new_dir "$dir/out"
  export STAGE_HOME="$dir/home" TMPDIR="$dir/home/tmp" PR_EVIDENCE_PLAYWRIGHT_DIR="$dir/browser" OUT_DIR="$dir/out"
  as_check mkdir "$TMPDIR"
  as_check ln -s /opt/laurel-tools/playwright/node_modules "$PR_EVIDENCE_PLAYWRIGHT_DIR/node_modules"
}

# Sets the result and ends the script. The message comes first and the end of the log follows it.
finish() {
  local outcome="$1" message="${2:-}" log="${3:-}" text="" peak
  kill_check_user
  if [ -n "$message" ]; then
    text="$message"
    if [ -n "$log" ]; then text="$text"$'\n'"$(tail -c 20000 "$log" | /opt/laurel-tools/bin/node /opt/laurel-capture/evidence.js plain)"; fi
    if [ -n "${DEV_DB_PASSWORD:-}" ]; then text="${text//"$DEV_DB_PASSWORD"/[password]}"; fi
  fi
  printf '%s' "$text" >"$STATE/error"
  echo $((USED + SECONDS)) >"$STATE/used"
  if [ -r "$CGROUP/memory.peak" ]; then
    peak="$(cat "$CGROUP/memory.peak")"
    peak=$((peak / 1048576))
    echo "peak memory of this runner so far, with file cache: $peak MB" | tee -a "$STATE/timings"
  fi
  if [ "$NEEDED_PEAK" -gt 0 ]; then
    echo "highest memory read in this capture, without file cache: $NEEDED_PEAK MB" | tee -a "$STATE/timings"
  fi
  echo "capture: $outcome"
  # The prefix keeps a line from being read as a workflow command.
  if [ -n "$text" ]; then printf '%s\n' "$text" | sed 's/^/| /'; fi
  echo "$outcome" >"$STATE/outcome"
  exit 0
}

collect() {
  /opt/laurel-tools/bin/node /opt/laurel-capture/evidence.js collect "$1" "$2" "$3" >"$STATE/collect-$3.log" 2>&1
}

# Starts one version of the app and takes its pictures. Returns 1 when the app did not start, 2 when a page or
# download failed. Either way nothing of it is left running.
capture() {
  local label="$1" api="$2" fe="$3" database="$4" status=0
  use_home "$label"
  export DEV_DB_NAME="$database"
  stage start "$label" "$api" "$fe" || return 1
  stage shoot "$label" || status=2
  return "$status"
}

# A cancelled step can leave this script running, because the runner user may not signal root.
stop_run() {
  local pid
  if [ ! -f "$STATE/pid" ]; then return 0; fi
  pid="$(cat "$STATE/pid")"
  if grep -qsa capture.sh "/proc/$pid/cmdline"; then kill "$pid" || true; fi
  rm -f "$STATE/pid"
}

install_copies() {
  local scripts="$1" api="$2" fe="$3" runner="$4"
  # Not -x: the runner's work folder is mounted noexec, so that test is false there for every file.
  [ -f "$api/bin/pr-evidence" ] && [ -f "$fe/package.json" ] || die "the staging copies are missing"
  [ -x /opt/laurel-tools/bin/node ] && [ -x /opt/laurel-tools/bin/ruby ] || die "this runner has no /opt/laurel-tools"
  kill_check_user
  rm -rf "${ROOT:?}"/* "$WORK"
  install -d -m 755 -o root -g root "$ROOT" "$STATE" "$ROOT/api" "$ROOT/fe"
  # The cache action uses this folder as the runner user. Root never writes in it, and laurelcheck does the reading.
  install -d -m 755 -o "$runner" "$ROOT/gems"
  install -m 755 -o root -g root "$scripts/capture.sh" "$ROOT/capture.sh"
  install -m 644 -o root -g root "$scripts/evidence.js" "$ROOT/evidence.js"
  tar -C "$api" --exclude=./.git -cf - . | tar -C "$ROOT/api" --no-same-owner -xf -
  tar -C "$fe" --exclude=./.git -cf - . | tar -C "$ROOT/fe" --no-same-owner -xf -
}

read_settings() {
  local line name
  while IFS= read -r line; do
    name="${line%%=*}"
    [[ " $SETTINGS " == *" $name "* ]] || die "unexpected database setting"
    export "$name=${line#*=}"
  done <"$STATE/settings"
  for name in $SETTINGS; do [ -n "${!name:-}" ] || die "a database setting is missing"; done
}

run() {
  local changed="$1" workspace="$2" block="$3" seconds="$4" status=0 problems="" log="" rest
  if [ "$changed" != api ] && [ "$changed" != fe ]; then usage; fi
  # Without its digits, only the added dot may be left. The dot keeps a trailing newline from being lost.
  rest="$(printf '%s.' "$seconds" | tr -d 0-9)"
  if [ -z "$seconds" ] || [ "$rest" != "." ]; then usage; fi
  USED=0
  if [ -f "$STATE/used" ]; then USED="$(cat "$STATE/used")"; fi
  if [ "$seconds" -gt $((LIMIT_SECONDS - USED)) ]; then seconds=$((LIMIT_SECONDS - USED)); fi
  DEADLINE=$((SECONDS + seconds))
  echo $$ >"$STATE/pid"
  rm -rf "$STATE/outcome" "$STATE/error" "$STATE/after" "$STATE/out"
  # A fault in this script itself still leaves a result.
  trap '[ -f "$STATE/outcome" ] || { echo setup >"$STATE/outcome"; echo "The capture script stopped early. The run log has the error." >"$STATE/error"; }' EXIT
  [ "$seconds" -ge 60 ] || finish setup "There was no time left to capture."
  [ -s "$STATE/settings" ] || finish setup "The evidence databases were not created."
  read_settings
  install -m 644 -o root -g root "$block" "$STATE/block.md"
  kill_check_user

  export LANG=C.UTF-8 RAILS_ENV=development COREPACK_ENABLE_DOWNLOAD_PROMPT=0 REDIS_URL="redis://127.0.0.1:$REDIS_PORT/0"
  export PLAYWRIGHT_BROWSERS_PATH="/opt/laurel-tools/browsers" BUNDLE_PATH="$WORK/gems" BUNDLE_FROZEN=true

  if [ ! -f "$STATE/staging-done" ]; then
    install -d -m 755 -o root -g root "$WORK"
    local dir
    for dir in gems api-staging fe-staging api-branch fe-branch; do new_dir "$WORK/$dir"; done
    copy_tree "$ROOT/api" api-staging
    copy_tree "$ROOT/fe" fe-staging
    use_home setup
    if [ -f "$ROOT/gems/gems.tar.gz" ]; then
      as_check tar -C "$WORK/gems" -xzf "$ROOT/gems/gems.tar.gz" || finish setup "The saved gems could not be read."
    fi
    stage gems staging "$WORK/api-staging" || finish setup "Installing the gems for staging failed." "$LOG"
    # Saved before any branch code runs here, so a branch cannot leave anything in the cache.
    if [ ! -f "$ROOT/gems/gems.tar.gz" ]; then
      as_check tar -C "$WORK/gems" -czf - . >"$STATE/gems.tar.gz"
    fi
    stage packages staging "" "$WORK/fe-staging" || finish setup "Installing the front-end packages for staging failed." "$LOG"

    # A page the branch adds is missing from staging, so a failed picture here is not an error.
    capture before "$WORK/api-staging" "$WORK/fe-staging" "$LAUREL_EVIDENCE_DB_STAGING" || status=$?
    [ "$status" != 1 ] || finish setup "Staging did not start, so the capture says nothing about this change." "$LOG"
    rm -rf "$STATE/before"
    collect "$OUT_DIR" "$STATE/before" before || true
    touch "$STATE/staging-done"
  fi

  local api="$WORK/api-staging" fe="$WORK/fe-staging"
  use_home setup
  if [ "$changed" = api ]; then
    api="$WORK/api-branch"
    copy_tree "$workspace" api-branch
    stage gems branch "$api" || finish failed "Installing this branch's gems failed." "$LOG"
  else
    fe="$WORK/fe-branch"
    copy_tree "$workspace" fe-branch
    if cmp -s "$workspace/yarn.lock" "$ROOT/fe/yarn.lock" && as_check test -d "$WORK/fe-staging/node_modules"; then
      # Staging is finished with them, and moving them saves an install.
      as_check rm -rf "$fe/node_modules"
      as_check mv "$WORK/fe-staging/node_modules" "$fe/node_modules"
    fi
    stage packages branch "" "$fe" || finish failed "Installing this branch's front-end packages failed." "$LOG"
  fi
  status=0
  capture after "$api" "$fe" "$LAUREL_EVIDENCE_DB" || status=$?
  [ "$status" != 1 ] || finish failed "The app did not start from this branch." "$LOG"
  if [ "$status" != 0 ]; then problems="Some pages or downloads could not be captured from this branch."; log="$LOG"; fi

  if ! collect "$OUT_DIR" "$STATE/after" after && [ -z "$problems" ]; then
    problems="Some captured files were refused."
    log="$STATE/collect-after.log"
  fi
  mkdir "$STATE/out"
  cp "$STATE/before"/* "$STATE/after"/* "$STATE/out/"

  use_home compare
  tar -C "$STATE/out" -cf - . | as_check tar -C "$OUT_DIR" --no-same-permissions -xf -
  status=0
  stage compare || status=$?
  if ! collect "$OUT_DIR" "$STATE/out" compare && [ "$status" = 0 ]; then
    status=1
    LOG="$STATE/collect-compare.log"
  fi
  if [ -z "$problems" ] && [ "$(cat "$STATE/out/after-manifest.json")" = "[]" ]; then
    problems="Nothing was captured from this branch."
  fi
  if [ "$status" != 0 ] && [ -z "$problems" ]; then
    problems="Comparing before and after found a problem."
    log="$LOG"
  fi
  [ -z "$problems" ] || finish failed "$problems" "$log"
  finish ok
}

[ $# -ge 1 ] || usage
command="$1"
shift
if [ "$command" = inner ]; then
  inner "$@"
  exit
fi

# Nothing from the job's environment reaches a process started below. The job holds tokens this script has no use for.
for name in $(compgen -e); do export -n "${name?}"; done
export PATH="/opt/laurel-tools/bin:$SYSTEM_PATH"
umask 022

if [ "$command" = install ] && [ $# = 4 ]; then
  install_copies "$@"
elif [ "$command" = settings ] && [ $# = 0 ]; then
  (umask 077; cat >"$STATE/settings")
elif [ "$command" = run ] && [ $# = 4 ]; then
  run "$@"
elif [ "$command" = stop ] && [ $# = 0 ]; then
  stop_run
  rm -f "$STATE/settings"
  kill_check_user
else
  usage
fi
