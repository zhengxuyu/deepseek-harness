#!/bin/bash
# Run dsh headless on one task. A caller starts this in the container; what a
# run does is harness_automation.py's docstring. The image carries both files
# in /opt/dsh-launch.
#
#   bash run_dsh.sh           the run
#   bash run_dsh.sh check     validate the image and settings, run nothing
#
# The settings (layout, route, model, delegation, time limit, and the key) come
# from the file DSH_ENV_FILE names when it exists, otherwise from the
# environment. A caller that cannot pass the key through the environment writes
# such a file, readable by root only and outside every directory it collects.
set -u

if [ -n "${DSH_ENV_FILE:-}" ] && [ -f "$DSH_ENV_FILE" ]; then
  set -a; source "$DSH_ENV_FILE"; set +a
fi

exec python3 "$(dirname "$(readlink -f "$0")")/harness_automation.py" "${1:-run}"
