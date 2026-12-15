import { randomUUID } from 'node:crypto';
import { invalidArgument, isValidHikooId, notFound } from '@hikoo-core/ai-law-contracts';
import { nonEmptyStringSchema, z } from '@hikoo-core/ai-tide-core';

const askUserOptionSchema = z.strictObject({
  label: nonEmptyStringSchema.max(120),
  description: z.string().trim().max(240).optional(),
});
const askUserQuestionSchema = z.strictObject({
  id: nonEmptyStringSchema.max(64).optional(),
  question: nonEmptyStringSchema.max(1000),
  options: z.array(askUserOptionSchema).min(2).max(12),
  multiSelect: z.boolean().optional(),
  allowOther: z.boolean().optional(),
});
export const askUserToolSchema = z.strictObject({
  questions: z.array(askUserQuestionSchema).min(1).max(6),
});
type AskUserToolInput = z.output<typeof askUserToolSchema>;
export type AskUserScope = `relay:${string}:${string}` | `secretary:${string}`;
export type AskUserQuestion = z.output<typeof askUserQuestionSchema> & { id: string; multiSelect: boolean; allowOther: boolean };
export interface AskUserPendingItem {
  id: string;
  scope: AskUserScope;
  recordId: string;
  questions: AskUserQuestion[];
  createdAt: string;
}
export type AskUserCancelReason = 'user_cancelled' | 'turn_interrupted' | 'session_stopped'
  | 'session_switched' | 'session_closed' | 'plugin_disposed';

export function parseAskUserScope(value: string): AskUserScope {
  const parts = value.split(':');
  if (parts[0] === 'secretary' && parts.length === 2 && isValidHikooId(parts[1])) return `secretary:${parts[1]}`;
  if (parts[0] === 'relay' && parts.length === 3 && isValidHikooId(parts[1]) && isValidHikooId(parts[2]))
    return `relay:${parts[1]}:${parts[2]}`;
  throw invalidArgument('Invalid ask_user scope.');
}

const answerEntrySchema = z.strictObject({
  questionId: nonEmptyStringSchema.max(64),
  selected: z.array(z.string().min(1).max(120)).max(12),
  otherText: nonEmptyStringSchema.trim().max(2000).optional(),
});
export type AskUserAnswerEntry = z.output<typeof answerEntrySchema>;
type Answer = AskUserAnswerEntry & { question: string };

const scopeInput = z.strictObject({ scope: z.string().transform(parseAskUserScope) });
const requestInput = scopeInput.extend({ requestId: nonEmptyStringSchema });
export const askUserInputs = {
  list: scopeInput,
  answer: requestInput.extend({ answers: z.array(answerEntrySchema).min(1).max(6) }),
  cancel: requestInput,
};

export function askUserUnavailable(reason: 'background_turn' | 'scope_inactive') {
  return { status: 'unavailable', reason, message: 'Interactive questions are unavailable in this turn. Use plain text if you need to ask the user.' } as const;
}

export function askUserUnsupportedChannel({ pluginId, channelName }: { pluginId: string; channelName: string }) {
  return { status: 'unsupported_channel', channel: { pluginId, channelLabel: channelName },
    message: 'This channel does not support interactive questions. List the options in a plain-text reply and wait for the user.' } as const;
}

function normalizeQuestions({ questions }: AskUserToolInput): AskUserQuestion[] {
  const ids = new Set<string>();
  return questions.map(({ options, id, ...entry }, index) => {
    const questionId = id ?? 'q' + (index + 1);
    if (questionId === '__proto__' || questionId === 'constructor' || questionId === 'prototype')
      throw invalidArgument('Reserved question ID.');
    if (ids.has(questionId)) throw invalidArgument('Question IDs must be unique.');
    ids.add(questionId);
    const normalized = options.map(option => ({ ...option, label: option.label.trim() }));
    if (new Set(normalized.map(({ label }) => label)).size !== normalized.length)
      throw invalidArgument('Option labels must be unique within each question.');
    return { ...entry, id: questionId, options: normalized, multiSelect: entry.multiSelect ?? false, allowOther: entry.allowOther ?? true };
  });
}

function validateAnswers(questions: AskUserQuestion[], answers: AskUserAnswerEntry[]): Answer[] {
  const byQuestion = new Map(answers.map(answer => [answer.questionId, answer]));
  if (byQuestion.size !== answers.length || answers.length !== questions.length)
    throw invalidArgument('Provide exactly one answer for each question.');
  return questions.map(({ id, question, options, multiSelect, allowOther }) => {
    const answer = byQuestion.get(id);
    if (!answer) throw invalidArgument('Provide exactly one answer for each question.');
    const { selected, otherText } = answer;
    if (new Set(selected).size !== selected.length || selected.some(label => !options.some(option => option.label === label)))
      throw invalidArgument('Select distinct options from the question.');
    if (otherText !== undefined && !allowOther) throw invalidArgument('This question does not accept other text.');
    const count = selected.length + Number(otherText !== undefined);
    if (count === 0 || (!multiSelect && count > 1)) throw invalidArgument('Invalid number of selections for the question.');
    return { ...answer, question };
  });
}

type Answered = { status: 'answered'; requestId: string; answers: Answer[] };
type Cancelled = { status: 'cancelled'; requestId: string; reason: AskUserCancelReason };
type Busy = { status: 'busy'; message: string };
type Pending = { item: AskUserPendingItem; resolve: (result: Answered | Cancelled) => void };
type ScopeInput = z.output<typeof scopeInput>;
type RequestInput = z.output<typeof requestInput>;

export class AskUserCoordinator {
  private readonly pending = new Map<AskUserScope, Map<string, Pending>>();
  private disposed = false;

  constructor(private readonly changed: (scope: AskUserScope) => void) {}

  ask(scope: AskUserScope, recordId: string, input: AskUserToolInput): Promise<Answered | Cancelled | Busy> {
    const id = randomUUID();
    if (this.disposed) return Promise.resolve({ status: 'cancelled', requestId: id, reason: 'plugin_disposed' });
    const queue = this.pending.get(scope) ?? new Map<string, Pending>();
    if (queue.size >= 8)
      return Promise.resolve({ status: 'busy', message: 'Too many pending questions. Use a plain-text reply or wait for the current questions.' });
    const item = { id, scope, recordId, questions: normalizeQuestions(input), createdAt: new Date().toISOString() };
    const promise = new Promise<Answered | Cancelled>(resolve => queue.set(id, { item, resolve }));
    this.pending.set(scope, queue);
    this.changed(scope);
    return promise;
  }

  list({ scope }: ScopeInput) {
    return { items: Array.from(this.pending.get(scope)?.values() ?? [], ({ item }) => item) };
  }

  answer({ scope, requestId, answers }: RequestInput & { answers: AskUserAnswerEntry[] }) {
    const entry = this.requireRequest(scope, requestId);
    const result: Answered = { status: 'answered', requestId, answers: validateAnswers(entry.item.questions, answers) };
    this.settle(entry, result);
    return { ok: true as const, ...result };
  }

  cancel({ scope, requestId }: RequestInput) {
    this.settle(this.requireRequest(scope, requestId), { status: 'cancelled', requestId, reason: 'user_cancelled' });
    return { ok: true as const, requestId, status: 'cancelled' as const };
  }

  cancelScope(scope: AskUserScope, reason: AskUserCancelReason) {
    const queue = this.pending.get(scope);
    if (!queue) return;
    this.pending.delete(scope);
    for (const [requestId, { resolve }] of queue) resolve({ status: 'cancelled', requestId, reason });
    this.changed(scope);
  }

  dispose() {
    this.disposed = true;
    for (const scope of this.pending.keys()) this.cancelScope(scope, 'plugin_disposed');
  }

  private requireRequest(scope: AskUserScope, requestId: string) {
    const entry = this.pending.get(scope)?.get(requestId);
    if (!entry) throw notFound('This question is no longer pending in this conversation.');
    return entry;
  }

  private settle({ item: { scope, id }, resolve }: Pending, result: Answered | Cancelled) {
    const queue = this.pending.get(scope)!;
    queue.delete(id);
    if (!queue.size) this.pending.delete(scope);
    resolve(result);
    this.changed(scope);
  }
}
