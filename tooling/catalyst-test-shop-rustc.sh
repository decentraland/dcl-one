#!/usr/bin/env bash
# Cargo's CI setting disables package-level incremental compilation. Keep the
# flag local to the Shop test binary. All other calls retain their usual wrapper.
set -eu
if [[ "${CARGO_PKG_NAME:-}" = catalyst-shop && "${CARGO_CRATE_NAME:-}" = catalyst_shop ]]; then
  for arg in "$@"; do
    if [[ "$arg" = --test ]]; then
      exec "$@" -C "incremental=${SHOP_TEST_STATE:?}"
    fi
  done
fi
if [[ -n "${SHOP_DEFAULT_WRAPPER:-}" ]]; then
  exec "$SHOP_DEFAULT_WRAPPER" "$@"
fi
exec "$@"
