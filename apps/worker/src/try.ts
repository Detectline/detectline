/**
 * A command-line tool to try the agent loop directly from the terminal without GitHub, the Redis queue or
 * the api (W1).
 *
 * Usage:
 *   pnpm --filter @detectline/worker try --url http://localhost:3001 --flow "Check the cart total with TEST10"
 *   [--trace-dir <dir>]    writes the training trace as JSONL
 *   [--device <device>]    desktop (default), galaxy_s24, pixel_10_pro, iphone_17_pro
 *   [--video-dir <dir>]    writes the run's masked video (WebM); kept whatever the result
 *   [--locale <locale>]    the browser's language, e.g. tr-TR (default en-US)
 *   [--timezone <zone>]    the browser's time zone, e.g. America/New_York
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { RunDevice } from "@detectline/shared";
import { assertRequiredEnv } from "./env";
import { runFlow } from "./agent/loop";
import { writeTrainingTraceFile } from "./training/trace";

const rawArgs = process.argv.slice(2).filter((arg) => arg !== "--");
const { values } = parseArgs({
  args: rawArgs,
  options: {
    url: { type: "string" },
    flow: { type: "string" },
    "trace-dir": { type: "string" },
    device: { type: "string" },
    "video-dir": { type: "string" },
    locale: { type: "string" },
    timezone: { type: "string" },
  },
  strict: true,
});

const device = RunDevice.safeParse(values.device ?? "desktop");
if (!values.url || !values.flow || !device.success) {
  console.error(
    'Usage: pnpm --filter @detectline/worker try --url <url> --flow "<instructions>" [--trace-dir <dir>] [--video-dir <dir>] [--locale <locale>] [--timezone <zone>] ' +
      `[--device ${RunDevice.options.join("|")}]`,
  );
  process.exit(1);
}

try {
  assertRequiredEnv(["ANTHROPIC_API_KEY"]);
} catch (err) {
  console.error(`[try] Couldn't start: ${
err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const traceDir = values["trace-dir"];
const videoDir = values["video-dir"];

const result = await runFlow(
  {
    runId: randomUUID(),
    baseUrl: values.url,
    flow: {
      name: "try",
      instructions: values.flow,
    },
    device: device.data,
    ...(values.locale ? { locale: values.locale } : {}),
    ...(values.timezone ? { timezoneId: values.timezone } : {}),
  },
  undefined,
  undefined,
  {
    ...(traceDir ? { onTrainingTrace: (trace) => writeTrainingTraceFile(traceDir, trace) } : {}),
    ...(videoDir
      ? {
          video: {
            dir: videoDir,
            keep: "always" as const,
            onVideo: (file: string) => console.error(`[try] video: ${file}`),
          },
        }
      : {}),
  },
);

console.log(JSON.stringify(result, null, 2));
