import { EXIT_CODE, type SingleResult } from "../schema/types.ts";
import { isFailedResult } from "./result.ts";

export type IconKind = "waiting" | "success" | "error" | "partialFail";

export interface OverviewCounts {
  success: number;
  failed: number;
  running: number;
  queued: number;
}

export interface OverviewOpts {
  mode: "chain" | "parallel";
  totalSteps?: number;
}

/** A settled, non-failed result. RUNNING is neither success nor failure yet. */
const isSuccessResult = (r: SingleResult): boolean =>
  r.exitCode !== EXIT_CODE.RUNNING && !isFailedResult(r);

const isFailedSettled = (r: SingleResult): boolean =>
  r.exitCode !== EXIT_CODE.RUNNING && isFailedResult(r);

/**
 * Pure derivation over a collection of sub-agent results: per-mode counts and
 * an icon kind. No theme, no strings — the ui layer maps `iconKind` to themed
 * characters, the strategy layer consumes `counts` for update text.
 *
 * Chain mode: `counts.running` is 1 when any step is still running, else 0;
 * success is measured against `opts.totalSteps ?? results.length`, so an
 * early-stopped chain (fewer steps than planned) derives "error".
 */
export function deriveOverview(
  results: SingleResult[],
  opts: OverviewOpts,
): { iconKind: IconKind; counts: OverviewCounts } {
  const counts: OverviewCounts = {
    success: results.filter(isSuccessResult).length,
    failed: results.filter(isFailedSettled).length,
    running: 0,
    queued: 0,
  };

  if (opts.mode === "parallel") {
    counts.running = results.filter(
      (r) => r.exitCode === EXIT_CODE.RUNNING && r.phase !== "queued",
    ).length;
    counts.queued = results.filter((r) => r.phase === "queued").length;
    return {
      iconKind:
        counts.running > 0 || counts.queued > 0
          ? "waiting"
          : counts.failed > 0
            ? "partialFail"
            : "success",
      counts,
    };
  }

  const hasRunning = results.some((r) => r.exitCode === EXIT_CODE.RUNNING);
  counts.running = hasRunning ? 1 : 0;
  const totalSteps = opts.totalSteps ?? results.length;
  return {
    iconKind: hasRunning
      ? "waiting"
      : counts.success === totalSteps
        ? "success"
        : "error",
    counts,
  };
}
