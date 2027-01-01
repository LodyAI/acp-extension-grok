import {
  errorResponse,
  logicalExtensionMethod,
  sessionUpdate,
  textContentBlock,
  trimmedString,
  unwrapGatewayRequest,
  wrapGatewayResult,
} from './wire.js';

/**
 * Single source of truth for all runtime->client interactive reverse requests
 * (plan review, user questions, and tool permissions).
 *
 * Invariants:
 * - Reverse request IDs are tracked independently of client->runtime request IDs.
 * - Plan reviews (`x.ai/exit_plan_mode`) and user questions (`x.ai/ask_user_question`)
 *   are NEVER auto-approved under Always Approve / YOLO.
 * - Only explicit user approval may return `approved` for a plan; errors,
 *   dismissals, and cancellation always resolve to `cancelled`.
 * - User questions translate to ACP form elicitation only when the client
 *   advertises `elicitation.form`; otherwise the native request passes through.
 *
 * @typedef {{
 *   kind: 'plan_review',
 *   id: import('./wire.js').JsonRpcId,
 *   sessionId: string,
 *   toolCallId: string,
 *   wrapped: boolean,
 *   feedbackSupported: boolean,
 *   phase: 'approval' | 'feedback',
 * }} PendingPlanReview
 *
 * @typedef {{
 *   kind: 'ask_user_question',
 *   id: import('./wire.js').JsonRpcId,
 *   sessionId: string,
 *   toolCallId: string,
 *   wrapped: boolean,
 *   questions: Array<{
 *     id: string,
 *     customFieldId: string,
 *     noteFieldId: string,
 *     question: string,
 *     header: string,
 *     options: Array<{ label: string, description?: string, preview?: string }>,
 *     multiSelect: boolean,
 *   }>,
 * }} PendingUserQuestion
 *
 * @typedef {{
 *   kind: 'permission',
 *   id: import('./wire.js').JsonRpcId,
 *   sessionId: string,
 * }} PendingPermission
 *
 * @typedef {PendingPlanReview | PendingUserQuestion | PendingPermission} PendingInteraction
 */

function normalizeQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return undefined;
  const normalized = [];
  for (let i = 0; i < rawQuestions.length; i += 1) {
    const item = rawQuestions[i];
    if (!item || typeof item !== 'object' || !trimmedString(item.question)) return undefined;
    const options = Array.isArray(item.options)
      ? item.options
          .filter((opt) => opt && typeof opt === 'object' && typeof opt.label === 'string' && opt.label)
          .map((opt) => ({
            label: opt.label,
            ...(typeof opt.description === 'string' ? { description: opt.description } : {}),
            ...(typeof opt.preview === 'string' ? { preview: opt.preview } : {}),
          }))
      : [];
    normalized.push({
      id: `q${i}`,
      customFieldId: `q${i}__custom`,
      noteFieldId: `q${i}__note`,
      question: item.question,
      header: trimmedString(item.header) ?? `Question ${i + 1}`,
      options,
      multiSelect: Boolean(item.multiSelect),
    });
  }
  return normalized;
}

function formatQuestionAnswer(question, content, metaAnswers) {
  const custom = trimmedString(content?.[question.customFieldId]);
  const note = trimmedString(content?.[question.noteFieldId]);

  if (custom) {
    return question.multiSelect
      ? [custom, ...(note ? [`Note: ${note}`] : [])]
      : note
        ? `${custom} (${note})`
        : custom;
  }

  const raw =
    content?.[question.id] ?? metaAnswers?.[question.id] ?? metaAnswers?.[question.question];

  if (question.multiSelect) {
    const selected = Array.isArray(raw)
      ? raw.map(trimmedString).filter(Boolean)
      : trimmedString(raw)
        ? [trimmedString(raw)]
        : [];
    if (note) selected.push(`Note: ${note}`);
    return selected;
  }

  const selected =
    trimmedString(raw) ??
    (Array.isArray(raw) ? raw.map(trimmedString).filter(Boolean).join(', ') : '');
  if (selected && note) return `${selected} (${note})`;
  return selected || note || '';
}

function selectYoloAllowOption(options) {
  if (!Array.isArray(options)) return undefined;
  const isSelectable = (option) => typeof option?.optionId === 'string';
  return (
    options.find((option) => isSelectable(option) && option.kind === 'allow_once') ??
    options.find((option) => isSelectable(option) && option.kind === 'allow_always')
  );
}

export class GrokClientInteractionManager {
  constructor(contract) {
    this.contract = contract;
    /** @type {Map<import('./wire.js').JsonRpcId, PendingInteraction>} */
    this.pending = new Map();
  }

  hasPending(sessionId) {
    for (const entry of this.pending.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  }

  handleReverseRequest(message, { sessions, capabilities, permissionModeForSession }) {
    const logicalMethod = logicalExtensionMethod(message.method);

    if (logicalMethod === this.contract.planApprovalRequest) {
      return this.startPlanReview(message, sessions, capabilities);
    }

    if (logicalMethod === this.contract.askUserQuestionRequest) {
      return this.startUserQuestion(message, sessions, capabilities);
    }

    if (message.method === 'session/request_permission') {
      const sessionId = message.params?.sessionId;
      if (message.id === undefined || !sessions.has(sessionId)) return undefined;

      if (
        permissionModeForSession(sessionId) === 'always-approve' &&
        !message.params?._meta?.lody?.elicitation &&
        message.params?.toolCall?.kind !== 'switch_mode'
      ) {
        const allow = selectYoloAllowOption(message.params?.options);
        if (allow) {
          return {
            toRuntime: [
              {
                jsonrpc: '2.0',
                id: message.id,
                result: { outcome: { outcome: 'selected', optionId: allow.optionId } },
              },
            ],
            toClient: [],
          };
        }
      }

      this.pending.set(message.id, { kind: 'permission', id: message.id, sessionId });
      return {
        sessionId,
        toRuntime: [],
        toClient: [message],
      };
    }

    return undefined;
  }

  startPlanReview(message, sessions, capabilities) {
    if (message.id === undefined) return { toRuntime: [], toClient: [] };
    const { wrapped, params } = unwrapGatewayRequest(message, this.contract.planApprovalRequest);
    const { sessionId, toolCallId, planContent } = params ?? {};
    if (
      !sessions.has(sessionId) ||
      typeof toolCallId !== 'string' ||
      !toolCallId ||
      (planContent != null && typeof planContent !== 'string')
    ) {
      return {
        toRuntime: [errorResponse(message.id, 'Invalid plan approval request')],
        toClient: [],
      };
    }
    const plan = planContent ?? '';
    this.pending.set(message.id, {
      kind: 'plan_review',
      id: message.id,
      sessionId,
      toolCallId,
      wrapped,
      feedbackSupported: Boolean(capabilities?.elicitation?.form),
      phase: 'approval',
    });
    const separatePlan = capabilities?.plan != null;
    const toolCall = {
      toolCallId,
      title: 'Implement this plan?',
      kind: 'switch_mode',
      status: 'pending',
      rawInput: { plan },
      content:
        separatePlan && plan.trim()
          ? []
          : [textContentBlock(plan.trim() ? plan : 'No plan written yet.')],
    };
    const toClient = [];
    if (separatePlan) {
      toClient.push(
        sessionUpdate(sessionId, {
          sessionUpdate: 'plan_update',
          plan: { type: 'markdown', planId: toolCallId, content: plan },
        })
      );
    }
    toClient.push(sessionUpdate(sessionId, { sessionUpdate: 'tool_call', ...toolCall }));
    toClient.push({
      jsonrpc: '2.0',
      id: message.id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: 'approve', name: 'Implement this plan', kind: 'allow_once' },
          { optionId: 'revise', name: 'Keep planning', kind: 'reject_once' },
          { optionId: 'abandon', name: 'Exit without implementing this plan', kind: 'reject_once' },
        ],
      },
    });
    return { sessionId, toRuntime: [], toClient };
  }

  startUserQuestion(message, sessions, capabilities) {
    if (!capabilities?.elicitation?.form) return undefined;
    if (message.id === undefined) return { toRuntime: [], toClient: [] };
    const { wrapped, params } = unwrapGatewayRequest(message, this.contract.askUserQuestionRequest);
    const { sessionId, toolCallId } = params ?? {};
    const questions = normalizeQuestions(params?.questions);
    if (!sessions.has(sessionId) || typeof toolCallId !== 'string' || !toolCallId || !questions) {
      return {
        toRuntime: [errorResponse(message.id, 'Invalid user question request')],
        toClient: [],
      };
    }

    const supportsAnswerNotes = capabilities._meta?.lody?.elicitation?.answerNotes === true;
    const properties = {};
    const lodyQuestions = [];

    for (const q of questions) {
      const enumValues = q.options.map((option) => option.label);
      properties[q.id] = q.multiSelect
        ? {
            type: 'array',
            title: q.header,
            description: q.question,
            items: enumValues.length ? { type: 'string', enum: enumValues } : { type: 'string' },
          }
        : {
            type: 'string',
            title: q.header,
            description: q.question,
            ...(enumValues.length ? { enum: enumValues } : {}),
          };
      properties[q.customFieldId] = {
        type: 'string',
        title: 'Other',
        description: `Custom answer for: ${q.question}`,
        _meta: { lody: { elicitation: { version: 1, customAnswerFor: q.id } } },
      };
      if (supportsAnswerNotes) {
        properties[q.noteFieldId] = {
          type: 'string',
          title: 'Note',
          description: `Optional note for: ${q.question}`,
          _meta: { lody: { elicitation: { version: 1, noteFor: q.id } } },
        };
      }
      lodyQuestions.push({
        id: q.id,
        question: q.question,
        header: q.header,
        options: q.options,
        multiSelect: q.multiSelect,
        allowCustomAnswer: true,
        ...(supportsAnswerNotes ? { note: { fieldId: q.noteFieldId, title: 'Note' } } : {}),
      });
    }

    this.pending.set(message.id, {
      kind: 'ask_user_question',
      id: message.id,
      sessionId,
      toolCallId,
      wrapped,
      questions,
    });

    return {
      sessionId,
      toRuntime: [],
      toClient: [
        {
          jsonrpc: '2.0',
          id: message.id,
          method: 'elicitation/create',
          params: {
            sessionId,
            toolCallId,
            mode: 'form',
            message:
              questions.length === 1
                ? questions[0].question
                : 'Please answer the following questions.',
            requestedSchema: { type: 'object', properties },
            _meta: {
              lody: {
                elicitation: { version: 1, questions: lodyQuestions },
              },
            },
          },
        },
      ],
    };
  }

  handleClientResponse(message) {
    if (typeof message.method === 'string') return undefined;
    const entry = this.pending.get(message.id);
    if (!entry) return undefined;

    if (entry.kind === 'permission') {
      this.pending.delete(entry.id);
      return { sessionId: entry.sessionId, toRuntime: [message], toClient: [] };
    }

    if (entry.kind === 'plan_review') {
      if (entry.phase === 'feedback') {
        const feedback =
          !message.error &&
          message.result?.action === 'accept' &&
          typeof message.result.content?.feedback === 'string'
            ? message.result.content.feedback
            : undefined;
        return this.finishPlanReview(entry, 'cancelled', feedback);
      }
      const selected =
        message.result?.outcome?.outcome === 'selected'
          ? message.result.outcome.optionId
          : undefined;
      if (!message.error && selected === 'approve') return this.finishPlanReview(entry, 'approved');
      if (!message.error && selected === 'abandon') return this.finishPlanReview(entry, 'abandoned');
      if (!message.error && selected === 'revise' && entry.feedbackSupported) {
        entry.phase = 'feedback';
        return {
          sessionId: entry.sessionId,
          toRuntime: [],
          toClient: [
            {
              jsonrpc: '2.0',
              id: entry.id,
              method: 'elicitation/create',
              params: {
                sessionId: entry.sessionId,
                toolCallId: `${entry.toolCallId}:feedback`,
                mode: 'form',
                message: 'What should change in the plan?',
                requestedSchema: {
                  type: 'object',
                  properties: { feedback: { type: 'string', title: 'Feedback' } },
                },
                _meta: { lody: { elicitation: { version: 1 } } },
              },
            },
          ],
        };
      }
      return this.finishPlanReview(entry, 'cancelled');
    }

    // ask_user_question
    this.pending.delete(entry.id);
    if (message.error || message.result?.action !== 'accept') {
      return this.finishUserQuestion(entry, { outcome: 'cancelled' });
    }
    const content =
      message.result.content && typeof message.result.content === 'object'
        ? message.result.content
        : {};
    const metaAnswers =
      message.result._meta?.lody?.elicitation?.answers &&
      typeof message.result._meta.lody.elicitation.answers === 'object'
        ? message.result._meta.lody.elicitation.answers
        : undefined;
    const answers = {};
    for (const q of entry.questions) {
      const value = formatQuestionAnswer(q, content, metaAnswers);
      if (Array.isArray(value) ? value.length > 0 : Boolean(value)) {
        answers[q.question] = value;
      }
    }
    return this.finishUserQuestion(entry, { outcome: 'accepted', answers });
  }

  finishPlanReview(entry, outcome, feedback) {
    this.pending.delete(entry.id);
    const payload = { outcome, ...(feedback ? { feedback } : {}) };
    const toClient = [
      sessionUpdate(entry.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: entry.toolCallId,
        status: 'completed',
        rawOutput: payload,
      }),
    ];
    if (entry.phase === 'feedback') {
      toClient.push(
        sessionUpdate(entry.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: `${entry.toolCallId}:feedback`,
          status: 'completed',
        })
      );
    }
    return {
      sessionId: entry.sessionId,
      toRuntime: [{ jsonrpc: '2.0', id: entry.id, result: wrapGatewayResult(entry.wrapped, payload) }],
      toClient,
    };
  }

  finishUserQuestion(entry, payload) {
    return {
      sessionId: entry.sessionId,
      toRuntime: [{ jsonrpc: '2.0', id: entry.id, result: wrapGatewayResult(entry.wrapped, payload) }],
      toClient: [],
    };
  }

  cancelSession(sessionId) {
    const toRuntime = [];
    const toClient = [];
    let changed = false;
    for (const entry of [...this.pending.values()]) {
      if (entry.sessionId !== sessionId) continue;
      changed = true;
      if (entry.kind === 'permission') {
        this.pending.delete(entry.id);
        continue;
      }
      const res =
        entry.kind === 'plan_review'
          ? this.finishPlanReview(entry, 'cancelled')
          : (this.pending.delete(entry.id), this.finishUserQuestion(entry, { outcome: 'cancelled' }));
      toRuntime.push(...res.toRuntime);
      toClient.push(...res.toClient);
    }
    return { toRuntime, toClient, changed };
  }
}
