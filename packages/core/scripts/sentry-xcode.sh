#!/bin/bash
# Sentry Bundle React Native code and images
# PWD=ios

# print commands before executing them and stop on first error
set -x -e

# WITH_ENVIRONMENT is executed by React Native

LOCAL_NODE_BINARY=${NODE_BINARY:-node}

# The project root by default is one level up from the ios directory
# SENTRY_PROJECT_ROOT can be set to override this for monorepo setups
# where the ios directory is not directly under the project root.
# See: https://github.com/getsentry/sentry-react-native/issues/2880
RN_PROJECT_ROOT="${SENTRY_PROJECT_ROOT:-${PROJECT_DIR}/..}"

[ -z "$SENTRY_PROPERTIES" ] && export SENTRY_PROPERTIES=sentry.properties
[ -z "$SENTRY_DOTENV_PATH" ] && [ -f "$RN_PROJECT_ROOT/.env.sentry-build-plugin" ] && export SENTRY_DOTENV_PATH="$RN_PROJECT_ROOT/.env.sentry-build-plugin"
[ -z "$SOURCEMAP_FILE" ] && export SOURCEMAP_FILE="$DERIVED_FILE_DIR/main.jsbundle.map"
# Resolve relative SOURCEMAP_FILE to absolute. The script runs from `ios/` (Xcode's PWD),
# but users typically specify paths relative to the project root. Without this, sentry-cli
# would resolve relative paths against `ios/` and fail to find the file.
# See: https://github.com/getsentry/sentry-react-native/issues/3889
if [[ "$SOURCEMAP_FILE" != /* ]]; then
  export SOURCEMAP_FILE="$(cd "$RN_PROJECT_ROOT" && pwd)/${SOURCEMAP_FILE#./}"
fi

# Picks the Sentry CLI and sets SENTRY_CLI_EXECUTABLE and SENTRY_CLI_MAJOR. The v4 CLI doesn't read
# sentry.properties or .env files, so for v4 this also passes their values as environment variables.
# Not traced: it handles the auth token.
set +x
SCRIPTS_DIR=$(dirname "$0")
SENTRY_CLI_ENV=$("$LOCAL_NODE_BINARY" "$SCRIPTS_DIR/sentry-cli-env.js" "$SENTRY_PROPERTIES" "$SENTRY_DOTENV_PATH") || SENTRY_CLI_ENV=""
while IFS= read -r SENTRY_CLI_ENV_LINE; do
  if [ -n "$SENTRY_CLI_ENV_LINE" ]; then
    export "${SENTRY_CLI_ENV_LINE?}"
  fi
done <<SENTRY_CLI_ENV_EOF
$SENTRY_CLI_ENV
SENTRY_CLI_ENV_EOF
set -x

# React Native's bundle phase runs this script without an argument when REACT_NATIVE_XCODE points at it.
# Prefer the script in REACT_NATIVE_PATH, the build setting React Native's CocoaPods setup writes (0.69+),
# so hoisted monorepos, where react-native is not in ../node_modules, find it. Only use it if the script
# exists there. See https://github.com/getsentry/sentry-react-native/issues/7175
if [ -n "$REACT_NATIVE_PATH" ] && [ -f "$REACT_NATIVE_PATH/scripts/react-native-xcode.sh" ]; then
  REACT_NATIVE_XCODE_DEFAULT="$REACT_NATIVE_PATH/scripts/react-native-xcode.sh"
else
  REACT_NATIVE_XCODE_DEFAULT="../node_modules/react-native/scripts/react-native-xcode.sh"
fi
REACT_NATIVE_XCODE="${1:-$REACT_NATIVE_XCODE_DEFAULT}"

[[ "$AUTO_RELEASE" == false ]] && [[ -z "$BUNDLE_COMMAND" || "$BUNDLE_COMMAND" != "ram-bundle" ]] && NO_AUTO_RELEASE="--no-auto-release"
if [ "$SENTRY_CLI_MAJOR" = 3 ]; then
  # TODO(next major): remove the Sentry CLI v3 arguments. See https://github.com/getsentry/sentry-react-native/issues/7073
  NO_WAIT=""
  BUILD_SCRIPT_FLAG=""
else
  # In CI, the Sentry CLI waits for Sentry to process the upload. Don't wait, unless the extra args ask for it.
  case " $SENTRY_CLI_EXTRA_ARGS $SENTRY_CLI_RN_XCODE_EXTRA_ARGS" in
    *" --wait"*) NO_WAIT="" ;;
    *) NO_WAIT="--no-wait" ;;
  esac
  BUILD_SCRIPT_FLAG="--build-script"
fi
ARGS="--allow-xcode-infoplist-preprocessing $NO_AUTO_RELEASE $NO_WAIT $SENTRY_CLI_EXTRA_ARGS $SENTRY_CLI_RN_XCODE_EXTRA_ARGS"

REACT_NATIVE_XCODE_WITH_SENTRY="\"$SENTRY_CLI_EXECUTABLE\" react-native xcode $ARGS $BUILD_SCRIPT_FLAG \"$REACT_NATIVE_XCODE\""

exitCode=0

if [ "$SENTRY_DISABLE_AUTO_UPLOAD" == true ]; then
  echo "SENTRY_DISABLE_AUTO_UPLOAD=true, skipping sourcemaps upload"
  # Re-quote so a project path containing spaces is not word-split when re-parsed by `sh -c`. See #6583.
  /bin/sh -c "\"$REACT_NATIVE_XCODE\""
elif echo "$CONFIGURATION" | grep -iq "debug"; then # case insensitive check for "debug"
  # Skip the source maps upload for *Debug* configuration, matching the behavior of the
  # native debug files upload (sentry-xcode-debug-files.sh) and the Android Gradle plugin.
  # Local Debug builds should not require Sentry credentials. Still run the React Native
  # bundling step so the build itself succeeds.
  # See: https://github.com/getsentry/sentry-react-native/issues/6399
  echo "Skipping source maps upload for *Debug* configuration"
  # Re-quote so a project path containing spaces is not word-split when re-parsed by `sh -c`. See #6583.
  /bin/sh -c "\"$REACT_NATIVE_XCODE\""
else
  # 'warning:' triggers a warning in Xcode, 'error:' triggers an error
  set +x +e # disable printing commands otherwise we might print `error:` by accident and allow continuing on error
  SENTRY_XCODE_COMMAND_OUTPUT=$(/bin/sh -c "\"$LOCAL_NODE_BINARY\" $REACT_NATIVE_XCODE_WITH_SENTRY" 2>&1)
  if [ $? -eq 0 ]; then
    echo "$SENTRY_XCODE_COMMAND_OUTPUT" | awk '{print "output: sentry-cli - " $0}'
  else
    if [ "$SENTRY_ALLOW_FAILURE" == true ]; then
      echo "$SENTRY_XCODE_COMMAND_OUTPUT" | awk '{print "warning: sentry-cli - " $0}'
      echo "warning: sentry-cli - Source maps upload failed, but continuing build because SENTRY_ALLOW_FAILURE=true"
    else
      echo "$SENTRY_XCODE_COMMAND_OUTPUT" | awk '{print "error: sentry-cli - " $0}'
      echo "error: sentry-cli - To disable source maps auto upload, set SENTRY_DISABLE_AUTO_UPLOAD=true in your environment variables. Or to allow failing upload, set SENTRY_ALLOW_FAILURE=true"
      exitCode=1
    fi
  fi
  set -x -e # re-enable
fi

[ -z "$SENTRY_COLLECT_MODULES" ] && SENTRY_RN_PACKAGE_PATH=$("$LOCAL_NODE_BINARY" --print "require('path').dirname(require.resolve('@sentry/react-native/package.json'))")
[ -z "$SENTRY_COLLECT_MODULES" ] && SENTRY_COLLECT_MODULES="${SENTRY_RN_PACKAGE_PATH}/scripts/collect-modules.sh"

if [ -f "$SENTRY_COLLECT_MODULES" ]; then
  /bin/sh "$SENTRY_COLLECT_MODULES"
fi

# sentry.options.json Block
SENTRY_OPTIONS_FILE_ERROR_MESSAGE_POSTFIX="Skipping options file copy. To disable this behavior, set SENTRY_COPY_OPTIONS_FILE=false in your environment variables."
SENTRY_OPTIONS_FILE_NAME="sentry.options.json"
SENTRY_OPTIONS_FILE_DESTINATION_PATH="$CONFIGURATION_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/$SENTRY_OPTIONS_FILE_NAME"
[ -z "$SENTRY_OPTIONS_FILE_PATH" ] && SENTRY_OPTIONS_FILE_PATH="$RN_PROJECT_ROOT/$SENTRY_OPTIONS_FILE_NAME"
[ -z "$SENTRY_COPY_OPTIONS_FILE" ] && SENTRY_COPY_OPTIONS_FILE=true

if [ "$SENTRY_COPY_OPTIONS_FILE" = true ]; then
  if [[ -z "$CONFIGURATION_BUILD_DIR" ]]; then
    echo "[Sentry] CONFIGURATION_BUILD_DIR is not set. $SENTRY_OPTIONS_FILE_ERROR_MESSAGE_POSTFIX" 1>&2
  elif [[ -z "$UNLOCALIZED_RESOURCES_FOLDER_PATH" ]]; then
    echo "[Sentry] UNLOCALIZED_RESOURCES_FOLDER_PATH is not set. $SENTRY_OPTIONS_FILE_ERROR_MESSAGE_POSTFIX" 1>&2
  elif [ ! -f "$SENTRY_OPTIONS_FILE_PATH" ]; then
    echo "[Sentry] $SENTRY_OPTIONS_FILE_PATH not found. $SENTRY_OPTIONS_FILE_ERROR_MESSAGE_POSTFIX" 1>&2
  else
    cp "$SENTRY_OPTIONS_FILE_PATH" "$SENTRY_OPTIONS_FILE_DESTINATION_PATH"

    if [ -n "$SENTRY_ENVIRONMENT" ] || [ -n "$SENTRY_RELEASE" ] || [ -n "$SENTRY_DIST" ]; then
      if "$LOCAL_NODE_BINARY" -e "
        var fs = require('fs');
        var destPath = process.argv[1];
        var opts = JSON.parse(fs.readFileSync(destPath, 'utf8'));
        if (process.env.SENTRY_ENVIRONMENT) { opts.environment = process.env.SENTRY_ENVIRONMENT; }
        if (process.env.SENTRY_RELEASE) { opts.release = process.env.SENTRY_RELEASE; }
        if (process.env.SENTRY_DIST) { opts.dist = process.env.SENTRY_DIST; }
        fs.writeFileSync(destPath, JSON.stringify(opts));
      " -- "$SENTRY_OPTIONS_FILE_DESTINATION_PATH" 2>/dev/null; then
        [ -n "$SENTRY_ENVIRONMENT" ] && echo "[Sentry] Overriding 'environment' from SENTRY_ENVIRONMENT environment variable"
        [ -n "$SENTRY_RELEASE" ] && echo "[Sentry] Overriding 'release' from SENTRY_RELEASE environment variable"
        [ -n "$SENTRY_DIST" ] && echo "[Sentry] Overriding 'dist' from SENTRY_DIST environment variable"
      else
        echo "[Sentry] Failed to override options from environment variables, copied file as-is." 1>&2
      fi
    fi
    echo "[Sentry] Copied $SENTRY_OPTIONS_FILE_PATH to $SENTRY_OPTIONS_FILE_DESTINATION_PATH"
  fi
fi

exit $exitCode
