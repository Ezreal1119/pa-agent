import type { AutoSyncRun } from "../knowledge-sync/auto-sync.js";
import type { ScheduleSource, SftpScheduleClient } from "../sftp-sync/schedule.js";

type Timer = Pick<SftpScheduleClient, "status">;
type ImportReport = { created: string; finished?: string; status: string; counts: Record<string, number> };
type RunSummary = Omit<ImportReport, "created"> & { started: string };
type Task = {
  source: ScheduleSource;
  timer: Timer;
  lastRun: () => Promise<RunSummary | undefined>;
};

export async function syncOverview(options: {
  auto: { timer: Timer; lastRun: AutoSyncRun | null; lastFinished?: string; triggerAvailable: boolean };
  imports: { source: Exclude<ScheduleSource, "sync">; timer: Timer; latest: () => Promise<ImportReport | undefined> }[];
}) {
  const { auto } = options;
  const tasks: Task[] = [
    { source: "sync", timer: auto.timer, lastRun: async () => auto.lastRun ?? undefined },
    ...options.imports.map(({ source, timer, latest }) => ({ source, timer, lastRun: async () => {
      const report = await latest();
      return report && { ...report, started: report.created };
    } })),
  ];
  return Promise.all(tasks.map(async task => {
    const [timerResult, reportResult] = await Promise.allSettled([task.timer.status(), task.lastRun()]);
    const timer = timerResult.status === "fulfilled" ? timerResult.value : undefined;
    const run = reportResult.status === "fulfilled" ? reportResult.value : undefined;
    return {
      source: task.source,
      timer: timer?.available && "active" in timer ? {
        enabled: timer.enabled,
        active: timer.active,
        next: timer.nextRun,
      } : null,
      reportAvailable: reportResult.status === "fulfilled",
      lastRun: run ? {
        started: run.started, finished: run.finished, status: run.status, counts: run.counts,
      } : null,
      ...(task.source === "sync" ? {
        lastFinished: auto.lastFinished,
        triggerAvailable: auto.triggerAvailable,
        held: auto.lastRun?.held,
        invalid: auto.lastRun?.invalid,
        reportId: auto.lastRun?.jobIds.length === 1 ? auto.lastRun.jobIds[0] : undefined,
      } : {}),
    };
  }));
}
