import { Theme } from "@earendil-works/pi-coding-agent";
import { isFailedResult, type SingleResult } from "../result/result.ts";
import type { IconKind } from "../result/overview.ts";
import { EXIT_CODE } from "../schema/types.ts";

export function createUi(theme: Theme) {
  const icons = {
    success: () => theme.fg("success", "✓"),
    error: () => theme.fg("error", "✗"),
    waiting: () => theme.fg("warning", "⏳"),
    partialFail: () => theme.fg("warning", "◐"),
    byKind: (kind: IconKind) =>
      kind === "waiting"
        ? icons.waiting()
        : kind === "success"
          ? icons.success()
          : kind === "error"
            ? icons.error()
            : icons.partialFail(),
    singleResultToIcon: (r: SingleResult) =>
      r.exitCode === EXIT_CODE.RUNNING
        ? icons.waiting()
        : isFailedResult(r)
          ? icons.error()
          : icons.success(),
  };

  return {
    icons,
  };
}
