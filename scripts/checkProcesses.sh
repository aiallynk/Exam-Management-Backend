#!/usr/bin/env bash
# Read-only duplicate-process check for a Linux host (PM2, systemd or manual).
#   bash scripts/checkProcesses.sh
# Exits non-zero if the API, supervisor or backup worker runs more than once,
# or a knowledge/answer worker runs outside the supervisor.
# Run with sudo if the processes belong to another user.
set -u
[ -d /proc/self ] || { echo "Linux only"; exit 2; }
roles="server.js workers/workerSupervisor.js workers/backupWorker.js workers/knowledgeWorker.js workers/answerScriptWorker.js"
found=""; fail=0

for dir in /proc/[0-9]*; do
  cwd=$(readlink "$dir/cwd" 2>/dev/null) || continue
  grep -qs '"name": "exam-management-server"' "$cwd/package.json" || continue
  cmd=$(tr '\0' ' ' < "$dir/cmdline" 2>/dev/null)
  case "$cmd" in node*|*/node*) ;; *) continue ;; esac
  for role in $roles; do
    case "$cmd " in *"$role "*) ;; *) continue ;; esac
    pid=${dir#/proc/}
    ppid=$(awk '/^PPid:/{print $2}' "$dir/status")
    echo "pid=$pid parent=$ppid $role  ($cwd)"
    found="$found $role"
    case "$role" in
      workers/knowledgeWorker.js|workers/answerScriptWorker.js)
        if ! tr '\0' ' ' < "/proc/$ppid/cmdline" 2>/dev/null | grep -q 'workers/workerSupervisor.js'; then
          echo "  PROBLEM: not started by the supervisor"; fail=1
        fi ;;
    esac
  done
done

for role in server.js workers/workerSupervisor.js workers/backupWorker.js; do
  count=$(printf '%s\n' $found | grep -cx "$role")
  [ "$count" -gt 1 ] && { echo "PROBLEM: $role is running $count times"; fail=1; }
done
[ -z "$found" ] && echo "No Xamigo backend processes found."
[ "$fail" -eq 0 ] && echo "OK: no duplicates"
exit $fail
