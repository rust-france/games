#!/bin/bash
sleep 1
export TZ=${TZ:-UTC}
INTERNAL_IP=$(ip route get 1 | awk '{print $(NF-2);exit}')
export INTERNAL_IP
cd /home/container || exit 1

# Bound the whole preparation, including validation and archive processing.
# Hold the same open directory description during preparation AND the game.
# Never infer that a previous instance is dead from its age or a container PID.
if exec 9<. && flock -n -x 9; then
    timeout --kill-after=5s 1050s node /opt/rust-france/controller.js </dev/null &
else
    echo 'Rust-France: volume busy or lock unavailable (previous-attempt-pending). Check for another running instance.' >&2
    false &
fi
preparation=$!
stop_preparation() {
    trap '' TERM INT
    # A timeout is not an operator request. Mark the latter in this boot's private tmpfs.
    if [[ -d /tmp/rf-preparing && ! -L /tmp/rf-preparing ]]; then
        (set -C; : >/tmp/rf-preparing/stop)
    fi
    if [[ ! -f /tmp/rf-preparing/publishing && ! -f /tmp/rf-preparing/prepared ]]; then kill -TERM "$preparation" 2>/dev/null; fi
    if wait "$preparation" && [[ -f /tmp/rf-preparing/prepared ]]; then
        trap - TERM INT
        exec node /opt/rust-france/supervisor.js --cancel-prepared
    fi
    exit "$1"
}
trap 'stop_preparation 143' TERM INT
# Wings can send the egg stop command while the game wrapper does not exist yet.
# A timed read can return part of a line. Keep it until its newline, without echoing input.
partial=''
while kill -0 "$preparation" 2>/dev/null; do
    IFS= read -r -t 0.2 chunk
    status=$?
    partial+=${chunk}
    if (( status > 128 )); then
        if (( ${#partial} > 256 )); then partial='[oversize]'; fi
        continue
    fi
    if [[ $partial =~ ^[[:space:]]*quit[[:space:]]*$ ]]; then stop_preparation 0; fi
    if [[ -n $partial ]]; then echo 'Rust-France: preparing the game, command unavailable.'; fi
    partial=''
    if (( status != 0 )); then break; fi
done
wait "$preparation"
result=$?
trap - TERM INT
if [[ $result != 0 ]]; then
    echo 'Rust-France: preparation stopped. Waiting for Stop. Report if available: logs/startup/dernier-demarrage.txt'
    trap 'exit 0' TERM INT
    # Wait for Stop without a crash loop. Keep the volume lock until exit.
    while IFS= read -r command; do
        command=$partial$command
        partial=''
        [[ $command =~ ^[[:space:]]*quit[[:space:]]*$ ]] && exit 0
    done
    sleep infinity &
    sleeper=$!
    trap 'kill "$sleeper" 2>/dev/null; exit 0' TERM INT
    wait "$sleeper"
    exit 0
fi

# Preserve a split quit across the process boundary. Never export arbitrary console input.
if [[ $partial =~ ^[[:space:]]*(q|qu|qui|quit[[:space:]]*)?$ ]]; then
    export RF_STOP_PREFIX="$partial"
else
    export RF_STOP_PREFIX='[oversize]'
fi
export LD_LIBRARY_PATH="$PWD/RustDedicated_Data/Plugins/x86_64:$PWD"
exec node /opt/rust-france/supervisor.js --panel
