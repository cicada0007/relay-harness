#!/usr/bin/env bash
#
# Build the agent binaries for all platforms locally.
# Mirrors .github/workflows/build-binaries.yml
#
# Usage:
#   ./scripts/build-binaries.sh [--skip-install] [--skip-build] [--skip-deps] [--platform <platform>]
#
# Options:
#   --skip-install      Skip npm ci (the tree is already installed, e.g. by the release script's own npm ci)
#   --skip-build        Skip npm run build (dist/ is already built from this checkout)
#   --skip-deps         Skip installing cross-platform dependencies
#   --platform <name>   Build only for specified platform (darwin-arm64, darwin-x64, linux-x64, linux-arm64, windows-x64)
#
# The release ships the four unix archives as relay-<version>-<platform>.tar.gz (I2): scripts/pack-relay-release.mjs
# --binaries-dir packages/coding-agent/binaries takes the extracted folders below, stamps each one's package.json with
# the release's version and channel, and lists the archives in SHA256SUMS and latest.json. install.sh puts one in
# ~/.relay/versions/<version>/ and links ~/.relay/bin/relay to it.
#
# Output (APP_NAME below is the shipped command, e.g. relay-worker):
#   packages/coding-agent/binaries/
#     $APP_NAME-darwin-arm64.tar.gz
#     $APP_NAME-darwin-x64.tar.gz
#     $APP_NAME-linux-x64.tar.gz
#     $APP_NAME-linux-arm64.tar.gz
#     $APP_NAME-windows-x64.zip

set -euo pipefail

cd "$(dirname "$0")/.."

# The executable and the archives are named after the command the product
# ships, read from the one place that declares it (piConfig.name, the field
# src/config.ts exports as APP_NAME) so a rename never has to be repeated here.
APP_NAME="$(node scripts/build-agent-binary.mjs --print-name)"

SKIP_DEPS=false
SKIP_INSTALL=false
SKIP_BUILD=false
PLATFORM=""

while [[ $# -gt 0 ]]; do
    case $1 in
        --skip-deps)
            SKIP_DEPS=true
            shift
            ;;
        --skip-install)
            SKIP_INSTALL=true
            shift
            ;;
        --skip-build)
            SKIP_BUILD=true
            shift
            ;;
        --platform)
            PLATFORM="$2"
            shift 2
            ;;
        *)
            echo "Unknown option: $1"
            exit 1
            ;;
    esac
done

# Validate platform if specified
if [[ -n "$PLATFORM" ]]; then
    case "$PLATFORM" in
        darwin-arm64|darwin-x64|linux-x64|linux-arm64|windows-x64)
            ;;
        *)
            echo "Invalid platform: $PLATFORM"
            echo "Valid platforms: darwin-arm64, darwin-x64, linux-x64, linux-arm64, windows-x64"
            exit 1
            ;;
    esac
fi

if [[ "$SKIP_INSTALL" == "false" ]]; then
    echo "==> Installing dependencies..."
    npm ci
else
    echo "==> Skipping npm ci (--skip-install)"
fi

if [[ "$SKIP_DEPS" == "false" ]]; then
    echo "==> Installing cross-platform native bindings..."
    # npm ci only installs optional deps for the current platform
    # We need all platform bindings for bun cross-compilation
    # Use --force to bypass platform checks (os/cpu restrictions in package.json)
    # Install all in one command to avoid npm removing packages from previous installs
    npm install --no-save --force \
        @mariozechner/clipboard-darwin-arm64@0.3.0 \
        @mariozechner/clipboard-darwin-x64@0.3.0 \
        @mariozechner/clipboard-linux-x64-gnu@0.3.0 \
        @mariozechner/clipboard-linux-arm64-gnu@0.3.0 \
        @mariozechner/clipboard-win32-x64-msvc@0.3.0 \
        @img/sharp-darwin-arm64@0.34.5 \
        @img/sharp-darwin-x64@0.34.5 \
        @img/sharp-linux-x64@0.34.5 \
        @img/sharp-linux-arm64@0.34.5 \
        @img/sharp-win32-x64@0.34.5 \
        @img/sharp-libvips-darwin-arm64@1.2.4 \
        @img/sharp-libvips-darwin-x64@1.2.4 \
        @img/sharp-libvips-linux-x64@1.2.4 \
        @img/sharp-libvips-linux-arm64@1.2.4
else
    echo "==> Skipping cross-platform native bindings (--skip-deps)"
fi

if [[ "$SKIP_BUILD" == "false" ]]; then
    echo "==> Building all packages..."
    npm run build
else
    echo "==> Skipping npm run build (--skip-build)"
fi

echo "==> Building binaries..."
cd packages/coding-agent

# Clean previous builds
rm -rf binaries
mkdir -p binaries/{darwin-arm64,darwin-x64,linux-x64,linux-arm64,windows-x64}

# Determine which platforms to build
if [[ -n "$PLATFORM" ]]; then
    PLATFORMS=("$PLATFORM")
else
    PLATFORMS=(darwin-arm64 darwin-x64 linux-x64 linux-arm64 windows-x64)
fi

for platform in "${PLATFORMS[@]}"; do
    echo "Building for $platform..."
    # Externalize koffi to avoid embedding all 18 platform .node files (~74MB)
    # into every binary. Koffi is only used on Windows for VT input and the
    # call site has a try/catch fallback. For Windows builds, we copy the
    # appropriate .node file alongside the binary below.
    if [[ "$platform" == "windows-x64" ]]; then
        bun build --compile --external koffi --target=bun-$platform ./dist/bun/cli.js --outfile "binaries/$platform/$APP_NAME.exe"
    else
        bun build --compile --external koffi --target=bun-$platform ./dist/bun/cli.js --outfile "binaries/$platform/$APP_NAME"
    fi
done

# Sign the macOS builds (19 Nov 2026). `bun build --compile` appends the bundle to a runtime that the linker signed,
# which leaves that signature invalid ("code or signature have been modified"). macOS 26 still starts such a binary;
# macOS 27 kills it before it prints anything, so 0.6.132's installer stopped on a customer's Mac. An ad-hoc signature
# over the finished file is what Apple silicon requires, and each one is verified before it is packed. A Mac build that
# cannot be signed stops the build: it is never shipped unsigned.
for platform in "${PLATFORMS[@]}"; do
    case "$platform" in
        darwin-*) ;;
        *) continue ;;
    esac
    binary="binaries/$platform/$APP_NAME"
    echo "Signing $binary (ad hoc)..."
    if [[ "$(uname -s)" == "Darwin" ]]; then
        codesign --force --sign - "$binary"
        codesign --verify --strict "$binary"
    elif command -v rcodesign >/dev/null 2>&1; then
        rcodesign sign "$binary"
        rcodesign verify "$binary"
    else
        echo "error: $platform needs a signature, and this machine has neither codesign (macOS) nor rcodesign." >&2
        echo "       Build the release on a Mac, or install rcodesign (apple-codesign)." >&2
        exit 1
    fi
done

echo "==> Creating release archives..."

# Copy shared files to each platform directory
for platform in "${PLATFORMS[@]}"; do
    cp package.json binaries/$platform/
    cp README.md binaries/$platform/
    cp CHANGELOG.md binaries/$platform/
    cp ../../node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm binaries/$platform/
    mkdir -p binaries/$platform/theme
    cp dist/modes/interactive/theme/*.json binaries/$platform/theme/
    # Bundled assets are optional: the directory is absent when nothing ships in
    # it, and copied whole the moment something does.
    if compgen -G "dist/modes/interactive/assets/*" > /dev/null; then
        mkdir -p binaries/$platform/assets
        cp dist/modes/interactive/assets/* binaries/$platform/assets/
    fi
    cp -r dist/core/export-html binaries/$platform/
    # The Python runtime's source, which the kernel installs from (core/kernel/bootstrap.ts looks in
    # <package dir>/dist/relay-runtime, and a binary's package dir is the folder it sits in).
    mkdir -p binaries/$platform/dist
    cp -r dist/relay-runtime binaries/$platform/dist/
    cp -r docs binaries/$platform/
    cp -r examples binaries/$platform/
    cp -r skills binaries/$platform/

    # Copy koffi native module for Windows (needed for VT input support)
    if [[ "$platform" == "windows-x64" ]]; then
        mkdir -p binaries/$platform/node_modules/koffi/build/koffi/win32_x64
        cp ../../node_modules/koffi/index.js binaries/$platform/node_modules/koffi/
        cp ../../node_modules/koffi/package.json binaries/$platform/node_modules/koffi/
        cp ../../node_modules/koffi/build/koffi/win32_x64/koffi.node binaries/$platform/node_modules/koffi/build/koffi/win32_x64/
    fi
done

# Create archives
cd binaries

for platform in "${PLATFORMS[@]}"; do
    if [[ "$platform" == "windows-x64" ]]; then
        # Windows (zip)
        echo "Creating $APP_NAME-$platform.zip..."
        (cd $platform && zip -r "../$APP_NAME-$platform.zip" .)
    else
        # Unix platforms (tar.gz) - use wrapper directory for mise compatibility
        echo "Creating $APP_NAME-$platform.tar.gz..."
        mv $platform "$APP_NAME" && tar -czf "$APP_NAME-$platform.tar.gz" "$APP_NAME" && mv "$APP_NAME" $platform
    fi
done

# Extract archives for easy local testing
echo "==> Extracting archives for testing..."
for platform in "${PLATFORMS[@]}"; do
    rm -rf $platform
    if [[ "$platform" == "windows-x64" ]]; then
        mkdir -p $platform && (cd $platform && unzip -q "../$APP_NAME-$platform.zip")
    else
        tar -xzf "$APP_NAME-$platform.tar.gz" && mv "$APP_NAME" $platform
    fi
done

echo ""
echo "==> Build complete!"
echo "Archives available in packages/coding-agent/binaries/"
ls -lh *.tar.gz *.zip 2>/dev/null || true
echo ""
echo "Extracted directories for testing:"
for platform in "${PLATFORMS[@]}"; do
    echo "  binaries/$platform/$APP_NAME"
done
