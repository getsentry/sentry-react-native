#!/usr/bin/env bash
set -euo pipefail

tagPrefix='cli@'
repo="https://github.com/getsentry/toolkit.git"
packages=('sentry')

. $(dirname "$0")/update-package-json.sh
