#!/usr/bin/env bash
# dc.sh <endpoint> [body]  — talk to session.mjs; MSYS_NO_PATHCONV stops Git Bash rewriting "/cmd" into a path
export MSYS_NO_PATHCONV=1
ep=$1; shift
curl -s "localhost:${DC_PORT:-9333}/$ep" --data-binary "${*:-}"; echo
