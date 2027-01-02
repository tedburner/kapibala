import { z } from 'zod';

const id = z.string().min(1).max(256);
const name = z.string().trim().min(1).max(128);
const text = z.string().max(32000);
const revision = z.number().int().nonnegative();
const status = z.enum(['active', 'paused', 'archived']);
const formation = z.enum(['parallel', 'relay', 'compete', 'staged_review']);
const dispatchMode = z.enum(['lead_only', 'triage']);
const change = { operationId: id };

const memberInput = z.strictObject({
  memberKey: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
  handle: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
  roleTitle: name,
  kind: z.enum(['bot', 'agent']),
  botId: id.optional(),
  agentId: id.optional(),
});

const action = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('read'), teamId: id.optional(), threadId: id.optional() }),
  z.strictObject({
    type: z.literal('create'),
    ...change,
    slug: name.regex(/^[a-z][a-z0-9-]{0,47}$/),
    name,
    leadMemberKey: id,
    members: z.array(memberInput).min(1).max(16),
    defaultFormation: formation.optional(),
    defaultChatDispatchMode: dispatchMode.optional(),
  }),
  z.strictObject({ type: z.literal('status'), ...change, teamId: id, revision, status }),
  z.strictObject({
    type: z.literal('createThread'),
    ...change,
    teamId: id,
    title: name,
    dispatchMode: dispatchMode.optional(),
  }),
  z.strictObject({
    type: z.literal('setThreadMode'),
    ...change,
    teamId: id,
    threadId: id,
    dispatchMode,
  }),
  z.strictObject({
    type: z.literal('post'),
    ...change,
    teamId: id,
    threadId: id,
    body: text.trim().min(1),
  }),
  z.strictObject({ type: z.literal('stop'), ...change, teamId: id, threadId: id }),
  z.strictObject({ type: z.literal('retry'), ...change, teamId: id, threadId: id, turnId: id }),
  z.strictObject({
    type: z.literal('proposal'),
    ...change,
    teamId: id,
    proposalId: id,
    decision: z.enum(['apply', 'reject', 'revert']),
  }),
]);

/** 桌面本地固定团队与多 Bot 群聊受控 IPC 请求契约。 */
export const teamParams = z.strictObject({ workspaceId: id, action });

const teamSummary = z.strictObject({
  teamId: id,
  slug: name,
  name,
  status,
  revision,
  memberCount: revision,
  defaultFormation: formation,
  defaultChatDispatchMode: dispatchMode,
});

const threadSummary = z.strictObject({
  threadId: id,
  title: z.string(),
  dispatchMode: dispatchMode.optional(),
  lastSeq: revision,
  stoppedThroughSequence: revision,
  archived: z.boolean(),
});

const messageView = z.strictObject({
  messageId: id,
  seq: revision,
  kind: z.string(),
  senderKey: z.string(),
  senderName: z.string(),
  body: z.string(),
  createdAt: revision,
});

const turnView = z.strictObject({
  turnId: id,
  memberKey: z.string(),
  status: z.string(),
  reasonCode: z.string().optional(),
  triggerKind: z.string(),
});

const proposalView = z.strictObject({
  proposalId: id,
  proposedMarkdown: z.string(),
  rationale: z.string(),
  status: z.string(),
});

/** 桌面本地固定团队工作台受控投影结果。 */
export const teamResult = z.strictObject({
  teams: z.array(teamSummary),
  detail: z
    .strictObject({
      ...teamSummary.shape,
      leadMemberKey: id,
      members: z.array(
        z.strictObject({
          memberKey: id,
          handle: id,
          roleTitle: z.string(),
          kind: z.enum(['bot', 'agent']),
        }),
      ),
      threads: z.array(threadSummary),
      selectedThreadId: id.optional(),
      messages: z.array(messageView),
      turns: z.array(turnView),
      proposals: z.array(proposalView),
    })
    .optional(),
  notice: z.string().optional(),
});
