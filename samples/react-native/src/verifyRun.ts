import * as Sentry from '@sentry/react-native';
import { LaunchArguments } from 'react-native-launch-arguments';

interface VerifyRunArgs {
  verifyPr?: string;
  verifyCommit?: string;
  verifyRunId?: string;
}

/**
 * Tags every event with the verification run passed as launch arguments, so
 * the `verify-pr` skill can find its events in Sentry. Also sets them as scope
 * attributes, because metrics, logs and streamed spans carry attributes, not
 * tags. No-op without them.
 *
 * Android: `adb shell am start -n <app>/.MainActivity -e verifyRunId <id>`
 * Maestro: `launchApp: { arguments: { verifyRunId: <id> } }`
 */
export function tagVerifyRun(): void {
  const args = LaunchArguments.value<VerifyRunArgs>();
  const candidates: Record<string, string | undefined> = {
    'verify.pr': args.verifyPr,
    'verify.commit': args.verifyCommit,
    'verify.run_id': args.verifyRunId,
  };
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidates)) {
    if (value) {
      values[key] = String(value);
    }
  }
  if (Object.keys(values).length === 0) {
    return;
  }
  Sentry.setTags(values);
  Sentry.setAttributes(values);
}
