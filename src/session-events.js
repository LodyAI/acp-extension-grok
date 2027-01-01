import { LODY_EXTENSION_METHODS, LODY_TOOL_NAMES } from 'acp-extension-core';
import {
  errorResponse,
  isoToEpochSeconds,
  mergeLodyMeta,
  optionalNonnegativeNumber,
  sessionUpdate,
  stripLodyMetaKey,
  textContentBlock,
  trimmedString,
} from './wire.js';

const CANONICAL_TOOLS = new Map([
  ['scheduler_create', LODY_TOOL_NAMES.cronCreate],
  ['scheduler_delete', LODY_TOOL_NAMES.cronDelete],
  ['scheduler_list', LODY_TOOL_NAMES.cronList],
  ['image_gen', LODY_TOOL_NAMES.imageGeneration],
]);

const GOAL_ACTIONS = new Set(['set', 'pause', 'resume', 'clear']);
const GOAL_STATUS_MAP = {
  active: 'active',
  paused: 'paused',
  infra_paused: 'paused',
  infrapaused: 'paused',
  blocked: 'blocked',
  limited: 'limited',
  budget_exceeded: 'limited',
  complete: 'complete',
  completed: 'complete',
};

function taskDescription(item, fallback = 'Background task') {
  return (
    trimmedString(item.description) ??
    trimmedString(item.display_command) ??
    trimmedString(item.command) ??
    fallback
  );
}

function taskFingerprint(status, description, error = '') {
  return `${status}:${description}:${error}`;
}

function isFailedBackgroundTask(item) {
  return (
    item.status === 'failed' ||
    item.timed_out === true ||
    item.signal != null ||
    (typeof item.exit_code === 'number' && item.exit_code !== 0)
  );
}

function backgroundTaskError(item) {
  if (item.timed_out === true) return 'Background task timed out';
  if (typeof item.signal === 'string' && item.signal) return `Terminated by signal ${item.signal}`;
  if (typeof item.signal === 'number') return `Terminated by signal ${item.signal}`;
  if (typeof item.exit_code === 'number' && item.exit_code !== 0) {
    return `Exited with code ${item.exit_code}`;
  }
  return undefined;
}

function taskUpdateMessage(message, { toolCallId, title, kind, status, task, content }) {
  return {
    ...message,
    method: 'session/update',
    params: {
      ...message.params,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        title,
        kind,
        status,
        ...(content ? { content } : {}),
        _meta: mergeLodyMeta(message.params?.update?._meta, { task }),
      },
    },
  };
}

function normalizeGoalSnapshot(update) {
  const lowerStatus = (trimmedString(update.status) ?? '').toLowerCase();
  if (lowerStatus === 'cleared') return null;
  const objective = typeof update.objective === 'string' ? update.objective : '';
  if (!update.goal_id && !objective) return null;

  const iterations = optionalNonnegativeNumber(update.total_worker_rounds);
  const tokensUsed = optionalNonnegativeNumber(update.tokens_used);
  const elapsedMs = optionalNonnegativeNumber(update.elapsed_ms);
  const updatedAtEpochSeconds = isoToEpochSeconds(update.last_event_timestamp);
  const pauseMessage = trimmedString(update.pause_message);
  const lastEvent = trimmedString(update.last_event);
  const lastDetail = trimmedString(update.last_event_detail);
  const lastReason =
    pauseMessage ?? (lastEvent ? (lastDetail ? `${lastEvent}: ${lastDetail}` : lastEvent) : null);

  return {
    objective,
    status: GOAL_STATUS_MAP[lowerStatus] ?? 'active',
    ...(iterations !== undefined ? { iterations } : {}),
    lastReason,
    ...(updatedAtEpochSeconds !== undefined ? { updatedAtEpochSeconds } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    ...(elapsedMs !== undefined ? { timeUsedSeconds: Math.round(elapsedMs / 1_000) } : {}),
  };
}

/**
 * Owns per-session event translation and activity state:
 * - Scheduled & background tasks (`_meta.lody.task`, canonical tool names)
 * - Compaction & retry synthetic tool lifecycle (`_meta.lody.activity`)
 * - Autonomous goals (`goalControl` -> `/goal`, `goal_updated` -> `_meta.lody.goal`)
 * - Generated vs explicit title provenance (`session_summary_generated`)
 * - Session activity levels (`_lody/session/activity_update`)
 *
 * Invariants:
 * - `_lody/session/activity_update` is emitted only after native activity or live
 *   background-task signals are observed for an owned session, deduplicated on
 *   `(state, backgroundTaskCount)` with precedence `requires_action > running > idle`.
 * - Replayed events (`_meta.isReplay === true`) preserve task/goal translations
 *   without mutating live running counts or emitting live activity updates.
 * - Synthetic toolCallId namespaces (`grok-scheduled:`, `grok-bg:`, `grok-compact:`,
 *   `grok-retry:`) are disjoint.
 *
 * @typedef {{ handled: true, toClient: Array<Record<string, unknown>> }} HandledEvent
 * @typedef {{
 *   handled: false,
 *   message: Record<string, unknown>,
 *   prefixToClient: Array<Record<string, unknown>>,
 *   suffixToClient: Array<Record<string, unknown>>,
 * }} PassThroughEvent
 */
export class GrokSessionEvents {
  constructor(contract, { hasPendingInteraction = () => false } = {}) {
    this.contract = contract;
    this.hasPendingInteraction = hasPendingInteraction;
    this.bySession = new Map();
    this.sequence = 0;
  }

  ensure(sessionId) {
    let state = this.bySession.get(sessionId);
    if (!state) {
      state = {
        observedNativeActivity: false,
        runtimeWorking: false,
        runningBgTasks: new Set(),
        runningBgSubagents: new Set(),
        taskFingerprints: new Map(),
        activeRetry: undefined,
        lastGeneratedTitle: undefined,
        lastEmitted: { state: 'idle', backgroundTaskCount: 0 },
      };
      this.bySession.set(sessionId, state);
    }
    return state;
  }

  syncActivity(sessionId) {
    const state = this.bySession.get(sessionId);
    if (!state || !state.observedNativeActivity) return [];
    const nextState = this.hasPendingInteraction(sessionId)
      ? 'requires_action'
      : state.runtimeWorking
        ? 'running'
        : 'idle';
    const backgroundTaskCount = state.runningBgTasks.size + state.runningBgSubagents.size;
    if (
      state.lastEmitted.state === nextState &&
      state.lastEmitted.backgroundTaskCount === backgroundTaskCount
    ) {
      return [];
    }
    state.lastEmitted = { state: nextState, backgroundTaskCount };
    return [
      {
        jsonrpc: '2.0',
        method: LODY_EXTENSION_METHODS.sessionActivityUpdate,
        params: {
          version: 1,
          sessionId,
          state: nextState,
          backgroundTaskCount,
        },
      },
    ];
  }

  translatePrompt(message) {
    const goalControl = message.params?._meta?.lody?.goalControl;
    if (goalControl === undefined) return { message };
    if (
      !goalControl ||
      typeof goalControl !== 'object' ||
      goalControl.version !== 1 ||
      !GOAL_ACTIONS.has(goalControl.action)
    ) {
      return { error: errorResponse(message.id, 'Invalid Grok goalControl metadata') };
    }
    let command;
    if (goalControl.action === 'set') {
      const objective = trimmedString(goalControl.objective);
      if (!objective) {
        return {
          error: errorResponse(message.id, 'Grok goalControl set requires a non-empty objective'),
        };
      }
      command = `/goal ${objective}`;
    } else {
      command = `/goal ${goalControl.action}`;
    }
    const cleanedMeta = stripLodyMetaKey(message.params._meta, 'goalControl');
    const { _meta: _removed, ...restParams } = message.params;
    return {
      message: {
        ...message,
        params: {
          ...restParams,
          prompt: [{ type: 'text', text: command }],
          ...(cleanedMeta && Object.keys(cleanedMeta).length > 0 ? { _meta: cleanedMeta } : {}),
        },
      },
    };
  }

  handleSessionsChanged(params, ownsLiveSession) {
    const toClient = [];
    for (const row of Array.isArray(params?.upserted) ? params.upserted : []) {
      if (!row || typeof row.sessionId !== 'string' || !ownsLiveSession(row.sessionId)) continue;
      if (row.activity !== 'working' && row.activity !== 'idle') continue;
      const state = this.ensure(row.sessionId);
      state.observedNativeActivity = true;
      state.runtimeWorking = row.activity === 'working';
      toClient.push(...this.syncActivity(row.sessionId));
    }
    for (const sessionId of Array.isArray(params?.removed) ? params.removed : []) {
      const state = typeof sessionId === 'string' ? this.bySession.get(sessionId) : undefined;
      if (!state) continue;
      state.runtimeWorking = false;
      toClient.push(...this.syncActivity(sessionId));
    }
    return toClient;
  }

  /**
   * Processes owned-session notifications and updates before subagent/interaction routing.
   *
   * @returns {HandledEvent | PassThroughEvent}
   */
  handleOwnedUpdate(message, logicalMethod, { ownsLiveSession }) {
    const { sessionId, update } = message.params ?? {};
    const isReplay = message.params?._meta?.isReplay === true;

    const bg = this.translateBackgroundTask(message, logicalMethod, isReplay);
    if (bg) return { handled: true, toClient: bg };

    const activity = this.translateCompactionOrRetry(message, logicalMethod, isReplay);
    if (activity) return { handled: true, toClient: activity };

    if (
      logicalMethod === this.contract.sessionNotification &&
      update?.sessionUpdate === 'goal_updated'
    ) {
      return {
        handled: true,
        toClient: [
          {
            ...message,
            method: 'session/update',
            params: {
              ...message.params,
              update: {
                sessionUpdate: 'session_info_update',
                _meta: mergeLodyMeta(update._meta, { goal: normalizeGoalSnapshot(update) }),
              },
            },
          },
        ],
      };
    }

    const scheduled = this.translateScheduledTask(message, logicalMethod);
    if (scheduled !== undefined) {
      return { handled: true, toClient: scheduled ? [scheduled] : [] };
    }

    if (
      message.method === 'session/update' &&
      ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)
    ) {
      const native = update._meta?.['x.ai/tool'];
      const toolName =
        native?.version === 1 && native.namespace === 'grok_build'
          ? CANONICAL_TOOLS.get(native.name)
          : undefined;
      if (toolName) {
        message = {
          ...message,
          params: {
            ...message.params,
            update: {
              ...update,
              _meta: mergeLodyMeta(update._meta, { toolName }),
            },
          },
        };
      }
    }

    const suffixToClient = [];
    if (!isReplay && typeof sessionId === 'string') {
      if (
        message.method === 'session/update' &&
        update?.sessionUpdate === 'tool_call_update' &&
        update.status === 'completed'
      ) {
        const text = update.content?.[0]?.content?.text;
        const match =
          typeof text === 'string'
            ? /^Subagent started in background\.\nsubagent_id:\s*(\S+)/.exec(text)
            : null;
        if (match) {
          const state = this.ensure(sessionId);
          state.observedNativeActivity = true;
          state.runningBgSubagents.add(match[1]);
          suffixToClient.push(...this.syncActivity(sessionId));
        }
      } else if (
        logicalMethod === this.contract.sessionNotification &&
        update?.sessionUpdate === 'subagent_finished' &&
        typeof update.child_session_id === 'string'
      ) {
        const state = this.bySession.get(sessionId);
        if (state?.runningBgSubagents.delete(update.child_session_id)) {
          suffixToClient.push(...this.syncActivity(sessionId));
        }
      }
    }

    if (ownsLiveSession && typeof sessionId === 'string') {
      if (
        logicalMethod === this.contract.sessionNotification &&
        update?.sessionUpdate === 'session_summary_generated'
      ) {
        const summary = trimmedString(update.session_summary);
        if (summary) {
          this.ensure(sessionId).lastGeneratedTitle = summary;
          return { handled: true, toClient: [] };
        }
      }

      if (
        message.method === 'session/update' &&
        update?.sessionUpdate === 'session_info_update' &&
        trimmedString(update.title) &&
        !Object.hasOwn(update._meta?.lody ?? {}, 'titleSource')
      ) {
        const state = this.bySession.get(sessionId);
        const title = trimmedString(update.title);
        const generatedMatch = state?.lastGeneratedTitle === title;
        if (generatedMatch) state.lastGeneratedTitle = undefined;
        return {
          handled: true,
          toClient: [
            {
              ...message,
              params: {
                ...message.params,
                update: {
                  ...update,
                  _meta: mergeLodyMeta(update._meta, {
                    titleSource: generatedMatch ? 'generated' : 'explicit',
                  }),
                },
              },
            },
          ],
        };
      }
    }

    const prefixToClient =
      ownsLiveSession &&
      !isReplay &&
      typeof sessionId === 'string' &&
      ((message.method === 'session/update' &&
        ['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(
          update?.sessionUpdate
        )) ||
        (logicalMethod === this.contract.sessionNotification &&
          ['response_completed', 'turn_completed'].includes(update?.sessionUpdate)))
        ? this.finishActiveRetry(
            sessionId,
            update?.sessionUpdate === 'turn_completed' && update.stop_reason === 'error',
            update?.error?.message
          )
        : [];

    return { handled: false, message, prefixToClient, suffixToClient };
  }

  translateScheduledTask(message, logicalMethod) {
    const { update } = message.params ?? {};
    const event = update?.sessionUpdate;
    if (
      !['scheduled_task_created', 'scheduled_task_fired', 'scheduled_task_deleted'].includes(
        event
      ) ||
      ![`x.ai/${event}`, this.contract.sessionNotification].includes(logicalMethod) ||
      !trimmedString(update.task_id)
    ) {
      return undefined;
    }
    const deleted = event === 'scheduled_task_deleted';
    if (!deleted && (typeof update.prompt !== 'string' || typeof update.human_schedule !== 'string')) {
      return undefined;
    }
    // Shutdown removes a UI chip, not the persisted schedule. Core has no suspended status.
    if (deleted && update.reason === 'shutdown') return null;
    const taskId = `grok-scheduled:${update.task_id}`;
    const status = deleted
      ? 'completed'
      : event === 'scheduled_task_created'
        ? 'pending'
        : 'in_progress';
    const task = {
      version: 1,
      taskId,
      kind: 'scheduled',
      status,
      ...(!deleted ? { description: `${update.prompt} (${update.human_schedule})` } : {}),
      ...(deleted
        ? {
            summary: `Schedule removed (${typeof update.reason === 'string' ? update.reason : 'unknown'})`,
          }
        : {}),
    };
    return taskUpdateMessage(message, {
      toolCallId: taskId,
      title: task.description ?? 'Scheduled task removed',
      kind: 'other',
      status,
      task,
    });
  }

  translateBackgroundTask(message, logicalMethod, isReplay) {
    const { sessionId, update } = message.params ?? {};
    const event = update?.sessionUpdate;
    if (typeof sessionId !== 'string') return undefined;

    if (
      event === 'task_backgrounded' &&
      [this.contract.taskBackgroundedNotification, this.contract.sessionNotification].includes(
        logicalMethod
      )
    ) {
      const nativeId = trimmedString(update.task_id);
      if (!nativeId) return undefined;
      const id = `grok-bg:${nativeId}`;
      const description = taskDescription(update);
      const task = {
        version: 1,
        taskId: id,
        kind: 'background',
        status: 'in_progress',
        description,
        ...(trimmedString(update.tool_call_id) ? { parentToolCallId: update.tool_call_id } : {}),
      };
      const activity = [];
      if (!isReplay) {
        const state = this.ensure(sessionId);
        state.observedNativeActivity = true;
        state.runningBgTasks.add(nativeId);
        state.taskFingerprints.set(nativeId, taskFingerprint('in_progress', description));
        activity.push(...this.syncActivity(sessionId));
      }
      return [
        taskUpdateMessage(message, {
          toolCallId: id,
          title: description,
          kind: 'execute',
          status: 'in_progress',
          task,
        }),
        ...activity,
      ];
    }

    if (
      event === 'task_completed' &&
      [this.contract.taskCompletedNotification, this.contract.sessionNotification].includes(
        logicalMethod
      ) &&
      update.task_snapshot &&
      typeof update.task_snapshot === 'object'
    ) {
      const snap = update.task_snapshot;
      const nativeId = trimmedString(snap.task_id);
      if (!nativeId) return undefined;
      const id = `grok-bg:${nativeId}`;
      const failed = isFailedBackgroundTask(snap);
      const status = failed ? 'failed' : 'completed';
      const description = taskDescription(snap);
      const startedAtEpochSeconds = optionalNonnegativeNumber(snap.start_time?.secs_since_epoch);
      const endedAtEpochSeconds = optionalNonnegativeNumber(snap.end_time?.secs_since_epoch);
      const error = failed ? backgroundTaskError(snap) : undefined;
      const outputText = trimmedString(snap.output);
      const task = {
        version: 1,
        taskId: id,
        kind: 'background',
        status,
        description,
        ...(startedAtEpochSeconds !== undefined ? { startedAtEpochSeconds } : {}),
        ...(endedAtEpochSeconds !== undefined ? { endedAtEpochSeconds } : {}),
        ...(outputText ? { summary: outputText.slice(0, 500) } : {}),
        ...(error ? { error } : {}),
      };
      const activity = [];
      if (!isReplay) {
        const state = this.ensure(sessionId);
        state.observedNativeActivity = true;
        state.runningBgTasks.delete(nativeId);
        state.taskFingerprints.set(nativeId, taskFingerprint(status, description, error));
        activity.push(...this.syncActivity(sessionId));
      }
      return [
        taskUpdateMessage(message, {
          toolCallId: id,
          title: description,
          kind: 'execute',
          status,
          task,
        }),
        ...activity,
      ];
    }

    if (
      event === 'monitor_event' &&
      [this.contract.monitorEventNotification, this.contract.sessionNotification].includes(
        logicalMethod
      )
    ) {
      const nativeId = trimmedString(update.task_id);
      if (!nativeId) return undefined;
      const id = `grok-bg:${nativeId}`;
      const description = trimmedString(update.description) ?? 'Background monitor';
      const text = typeof update.event_text === 'string' ? update.event_text : undefined;
      const task = {
        version: 1,
        taskId: id,
        kind: 'background',
        status: 'in_progress',
        description,
        ...(text ? { summary: text } : {}),
      };
      const activity = [];
      if (!isReplay) {
        const state = this.ensure(sessionId);
        state.observedNativeActivity = true;
        const prev = state.taskFingerprints.get(nativeId);
        if (!prev?.startsWith('completed:') && !prev?.startsWith('failed:')) {
          state.runningBgTasks.add(nativeId);
        }
        activity.push(...this.syncActivity(sessionId));
      }
      return [
        taskUpdateMessage(message, {
          toolCallId: id,
          title: description,
          kind: 'execute',
          status: 'in_progress',
          task,
          content: text ? [textContentBlock(text)] : undefined,
        }),
        ...activity,
      ];
    }

    if (
      event === 'background_tasks' &&
      logicalMethod === this.contract.sessionNotification &&
      Array.isArray(update.tasks)
    ) {
      const state = this.ensure(sessionId);
      const toClient = [];
      const nextRunning = new Set();
      for (const item of update.tasks) {
        if (!item || typeof item !== 'object') continue;
        const nativeId = trimmedString(item.task_id);
        if (!nativeId) continue;
        const isRunning = item.status === 'running';
        if (isRunning) nextRunning.add(nativeId);
        const failed = !isRunning && isFailedBackgroundTask(item);
        const status = isRunning ? 'in_progress' : failed ? 'failed' : 'completed';
        const description = taskDescription(item);
        const error = failed ? backgroundTaskError(item) : undefined;
        const fingerprint = taskFingerprint(status, description, error);
        if (state.taskFingerprints.get(nativeId) === fingerprint) continue;
        state.taskFingerprints.set(nativeId, fingerprint);
        const id = `grok-bg:${nativeId}`;
        const startedAtEpochSeconds = isoToEpochSeconds(item.started_at);
        const endedAtEpochSeconds = isoToEpochSeconds(item.ended_at);
        toClient.push(
          taskUpdateMessage(message, {
            toolCallId: id,
            title: description,
            kind: 'execute',
            status,
            task: {
              version: 1,
              taskId: id,
              kind: 'background',
              status,
              description,
              ...(startedAtEpochSeconds !== undefined ? { startedAtEpochSeconds } : {}),
              ...(endedAtEpochSeconds !== undefined ? { endedAtEpochSeconds } : {}),
              ...(error ? { error } : {}),
            },
          })
        );
      }
      if (!isReplay) {
        state.observedNativeActivity = true;
        state.runningBgTasks = nextRunning;
        toClient.push(...this.syncActivity(sessionId));
      }
      return toClient;
    }

    return undefined;
  }

  translateCompactionOrRetry(message, logicalMethod, isReplay) {
    const { sessionId, update } = message.params ?? {};
    if (typeof sessionId !== 'string' || logicalMethod !== this.contract.sessionNotification) {
      return undefined;
    }

    if (update?.sessionUpdate === 'auto_compact_completed') {
      const eventId = trimmedString(message.params?._meta?.eventId) ?? String(++this.sequence);
      const usedTokensBefore = optionalNonnegativeNumber(update.tokens_before);
      const usedTokensAfter = optionalNonnegativeNumber(update.tokens_after);
      const preview = trimmedString(update.summary_preview);
      return [
        {
          ...message,
          method: 'session/update',
          params: {
            ...message.params,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: `grok-compact:${eventId}`,
              title: 'Context compacted',
              kind: 'other',
              status: 'completed',
              ...(preview ? { content: [textContentBlock(preview)] } : {}),
              _meta: mergeLodyMeta(update._meta, {
                activity: {
                  version: 1,
                  kind: 'context_compaction',
                  ...(usedTokensBefore !== undefined ? { usedTokensBefore } : {}),
                  ...(usedTokensAfter !== undefined ? { usedTokensAfter } : {}),
                },
              }),
            },
          },
        },
      ];
    }

    if (update?.sessionUpdate === 'retry_state') {
      if (isReplay) return [];
      const state = this.ensure(sessionId);
      if (update.type === 'retrying') {
        const isFirst = !state.activeRetry;
        if (isFirst) {
          state.activeRetry = {
            toolCallId: `grok-retry:${++this.sequence}`,
            startedAt: Date.now(),
            reason: undefined,
          };
        }
        const reason = trimmedString(update.reason);
        state.activeRetry.reason = reason ?? state.activeRetry.reason;
        const attempt = optionalNonnegativeNumber(update.attempt);
        const maxRetries = optionalNonnegativeNumber(update.max_retries);
        const title =
          attempt !== undefined && maxRetries !== undefined
            ? `Retrying request (${attempt}/${maxRetries})`
            : 'Retrying request';
        return [
          {
            ...message,
            method: 'session/update',
            params: {
              ...message.params,
              update: {
                sessionUpdate: isFirst ? 'tool_call' : 'tool_call_update',
                toolCallId: state.activeRetry.toolCallId,
                title,
                kind: 'other',
                status: 'in_progress',
                _meta: mergeLodyMeta(update._meta, {
                  activity: {
                    version: 1,
                    kind: 'retry',
                    automatic: true,
                    ...(reason ? { failureReason: reason } : {}),
                  },
                }),
              },
            },
          },
        ];
      }
      return this.finishActiveRetry(sessionId, update.type === 'failed', update.reason);
    }

    return undefined;
  }

  finishActiveRetry(sessionId, failed = false, reason) {
    const state = this.bySession.get(sessionId);
    if (!state?.activeRetry) return [];
    const active = state.activeRetry;
    state.activeRetry = undefined;
    const durationMs = Math.max(0, Date.now() - active.startedAt);
    const failureReason = trimmedString(reason) ?? active.reason;
    return [
      sessionUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: active.toolCallId,
        title: failed ? 'Retry failed' : 'Retry succeeded',
        kind: 'other',
        status: failed ? 'failed' : 'completed',
        _meta: {
          lody: {
            activity: {
              version: 1,
              kind: 'retry',
              automatic: true,
              durationMs,
              ...(failureReason ? { failureReason } : {}),
            },
          },
        },
      }),
    ];
  }

  onPromptSettled(sessionId, error) {
    if (!error) return this.finishActiveRetry(sessionId, false);
    const out = this.finishActiveRetry(sessionId, true, error.message);
    if (error.data?.kind === 'compact_failed') {
      const failureReason =
        trimmedString(error.data.message) ?? trimmedString(error.message) ?? 'Compaction failed';
      out.push(
        sessionUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: `grok-compact:${++this.sequence}`,
          title: 'Context compaction failed',
          kind: 'other',
          status: 'failed',
          _meta: {
            lody: {
              activity: {
                version: 1,
                kind: 'context_compaction',
                automatic: false,
                failureReason,
              },
            },
          },
        })
      );
    }
    return out;
  }

  cleanupSession(sessionId) {
    const state = this.bySession.get(sessionId);
    if (!state) return [];
    const out = this.finishActiveRetry(sessionId, true, 'Session closed');
    state.runtimeWorking = false;
    state.runningBgTasks.clear();
    state.runningBgSubagents.clear();
    out.push(...this.syncActivity(sessionId));
    this.bySession.delete(sessionId);
    return out;
  }
}
