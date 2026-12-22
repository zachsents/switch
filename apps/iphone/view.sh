#!/bin/sh
# The widgets' engine (apps/view, Rust) as the static library the app links, for the platform Xcode is
# building: a target's build phase in project.yml. A release is made small, but for what runs widgets'
# scripts, which is too slow for them so; a debug build is quick.
# Only Rust's own incremental build decides what to do, so it runs every time and is over at once when
# nothing changed. Its output is in the crate's target folder (CARGO_TARGET_DIR elsewhere).
set -eu
export PATH="$HOME/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
crate=$(cd "$(dirname "$0")/../view" && pwd)
case ${PLATFORM_NAME:-iphoneos} in
  iphonesimulator) target=aarch64-apple-ios-sim ;;
  *) target=aarch64-apple-ios ;;
esac
if ! command -v cargo >/dev/null; then
  echo "error: the iPhone app's widgets are Rust (apps/view): install it from https://rustup.rs" >&2
  exit 1
fi
if command -v rustup >/dev/null; then
  (cd "$crate" && rustup target list --installed | grep -qx "$target" || rustup target add "$target")
fi
profile=dev folder=debug
if [ "${CONFIGURATION:-Release}" != Debug ]; then profile=release folder=release; fi
out=${CARGO_TARGET_DIR:-$crate/target}
# Xcode's own settings (its SDK, its flags) are the app's, not what cargo builds this Mac's build tools with.
env -i HOME="$HOME" PATH="$PATH" CARGO_TARGET_DIR="$out" ${DEVELOPER_DIR:+DEVELOPER_DIR="$DEVELOPER_DIR"} \
  ${RUSTUP_HOME:+RUSTUP_HOME="$RUSTUP_HOME"} ${CARGO_HOME:+CARGO_HOME="$CARGO_HOME"} \
  IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-18.0}" \
  CARGO_PROFILE_RELEASE_OPT_LEVEL=s CARGO_PROFILE_RELEASE_LTO=fat CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
  cargo \
  --config 'profile.release.package.wasmi.opt-level=3' --config 'profile.release.package.wasmi_core.opt-level=3' \
  --config 'profile.release.package.wasmi_collections.opt-level=3' --config 'profile.release.package.wasmi_ir.opt-level=3' \
  rustc --quiet --locked --manifest-path "$crate/Cargo.toml" --lib --crate-type staticlib --target "$target" --profile "$profile"
to=${BUILT_PRODUCTS_DIR:-$out}
mkdir -p "$to"
cmp -s "$out/$target/$folder/libswitch_view.a" "$to/libswitch_view.a" || cp "$out/$target/$folder/libswitch_view.a" "$to/libswitch_view.a"
