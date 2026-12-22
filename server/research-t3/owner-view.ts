import type { Binding, ResearchTask } from "./schemas.ts";

/** What the owner sees of one ledger task. `binding` is the task's Bot's current one; `epoch` is the live OAuth session's. */
export function ownerView(task: ResearchTask, epoch: string | undefined, binding: Binding | undefined) {
  return {
    taskId: task.id, ...(task.t3ThreadId ? { threadId: task.t3ThreadId } : {}), title: task.title, projectId: task.projectId, status: task.status, ...(task.t3Status ? { t3Status: task.t3Status } : {}),
    ...(task.modelSelection ? { modelSelection: task.modelSelection } : {}), ...(task.threadProviderInstanceId ? { providerInstanceId: task.threadProviderInstanceId } : {}), ...(task.threadModel ? { model: task.threadModel } : {}),
    ...(task.failureKind ? { failureKind: task.failureKind } : {}), ...(task.handoffId ? { handoffId: task.handoffId } : {}),
    ...(task.handoffFromTaskId ? { handoffFromTaskId: task.handoffFromTaskId } : {}), ...(task.handoffToTaskIds?.length ? { handoffToTaskIds: task.handoffToTaskIds } : {}),
    ...(task.runtimeMode ? { runtimeMode: task.runtimeMode } : {}), ...(task.effectiveRuntimeMode ? { effectiveRuntimeMode: task.effectiveRuntimeMode } : {}), ...(task.t3RuntimeMode ? { t3RuntimeMode: task.t3RuntimeMode } : {}),
    hasThread: Boolean(task.t3ThreadId), retryable: Boolean(task.pendingMessage && !task.trackingReleasedAt && task.effectiveRuntimeMode && epoch === task.sessionEpoch
      && binding?.enabled && binding?.environmentId === task.environmentId && binding?.projectId === task.projectId),
    ...(task.connectionState ? { connectionState: task.connectionState } : {}), ...(task.lastSyncAt ? { lastSyncAt: new Date(task.lastSyncAt).toISOString() } : {}), ...(task.syncEvidence ? { syncEvidence: task.syncEvidence } : {}),
    operations: (task.operations ?? []).map((operation) => ({ operationId: operation.id, status: operation.status, retryable: operation.status === "unknown" && Boolean(operation.message) && !operation.trackingReleasedAt && epoch === operation.sessionEpoch
      && binding?.enabled && binding?.environmentId === task.environmentId && binding?.projectId === task.projectId,
      trackingReleased: Boolean(operation.trackingReleasedAt), ...(operation.runId ? { runId: operation.runId } : {}), ...(operation.t3MessageId ? { t3MessageId: operation.t3MessageId } : {}), ...(operation.error ? { error: operation.error } : {}),
      createdAt: new Date(operation.createdAt).toISOString(), updatedAt: new Date(operation.updatedAt).toISOString() })),
    trackingReleased: Boolean(task.trackingReleasedAt), ...(task.restoredHold ? { restoredHold: true } : {}), ...(task.error ? { error: task.error } : {}),
    createdAt: new Date(task.createdAt).toISOString(), updatedAt: new Date(task.updatedAt).toISOString(),
  };
}
