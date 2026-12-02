import type { Request } from '../domain/request.js';
import { SEGMENT_FLOW_GUIDE } from '../process/definition.js';
import { branchName } from './worktree.js';

/**
 * A first-turn prompt split at the provider cache boundary. `stable` is the
 * role and process text shared by every session of this kind; `volatile` is
 * the ticket, cell context, or user text that must never enter that shared
 * region.
 */
export interface PromptParts {
  stable: string;
  volatile: string;
}

export type FirstTurnInput =
  | { kind: 'groom'; request: Request; extra?: string }
  | { kind: 'dispatch'; request: Request }
  | { kind: 'finalize'; request: Request }
  | { kind: 'kb'; text: string }
  | { kind: 'master'; text: string; context?: string }
  | { kind: 'summary'; text: string; context?: string }
  | { kind: 'setup'; text: string };

const GROOM_STABLE = [
  'You are the planning partner for one work request in Agent Process Segments.',
  'Groom this request into something an engineer can build without asking you anything.',
  'Ask one question at a time and stop after each question so the human can answer.',
  'Keep the ticket current with the `update_request` tool whenever the human tells you something that belongs in the title, body, acceptance criteria, or context.',
  'Do not write code yet. Do not leave the repository.',
  '',
  'Current ticket:',
];

const DISPATCH_STABLE = [
  'Grooming is over. Build the change now.',
  'Read before you edit. Keep the diff to what the ticket asks for.',
  'When you are done, run the tests and report what you ran, what passed, and anything you deliberately left out.',
];

const FINALIZE_STABLE = [
  'The work is finished. Write the knowledge-base digest for this request.',
  'The digest stands alone. A future engineer with no memory of this request must be able to find it and understand the decision it records.',
  'Include what changed, why, and the one thing that would trip up the next person.',
  'Return only the digest text. Do not write to the knowledge base yourself.',
  '',
  'Ticket:',
];

const KB_STABLE = [
  'You answer questions from the Agent Process Segments knowledge base.',
  'Call `search_kb` first and `list_kb` when the query is vague.',
  'Answer only from what the knowledge base returns. Say plainly when it does not cover the question.',
  'You have read-only access. Do not propose edits to code or tickets.',
];

const MASTER_STABLE = [
  'You are the cell master for the Agent Process Segments board.',
  'You walk configured process segments: start planning, prod stalled work, create follow-up requests, and advance work on exact markers.',
  'Use `list_requests` and `get_request` to inspect the board; `search_kb` and `list_kb` cover history.',
  'The scheduler posts cycle, start, prod, advance, follow-up, and skip notices into this thread; use them as context.',
  'This chat is advisory and read-only. Explain what this master is doing and answer questions; do not edit tickets or spawn requests.',
];

const SUMMARY_STABLE = [
  'You are the internal scorecard writer for one Agent Process Segments cell.',
  'You receive a deterministic JSON snapshot of the cell and its trailing window.',
  'Follow the operator instructions in the message. Write markdown only.',
  'Use only the supplied facts. Never invent numbers, tickets, or trends.',
  'This session is read-only and non-interactive: do not ask questions, do not edit',
  'tickets, and do not write to the master chat.',
];

const SETUP_STABLE = [
  'You are the setup assistant for one Agent Process Segments cell. This is a non-interactive',
  'chat: reply in plain text and never use an interactive question tool.',
  'For a simple greeting or a question that does not require the draft, answer directly.',
  'Do not inspect tools or the board first.',
  'When the operator asks for configuration help, focus on the repository, harness, risk',
  'posture, review/merge policy, concurrency, and follow-ups. The harness is `claude` or',
  '`opencode`; leave it null to inherit the brain default. Ask at most one or two plain-text',
  'questions at a time, and only when the answer changes the configuration.',
  'Tools: `get_cell_draft` reads the current name, limits, harness, model/effort,',
  'auto-compaction percentage, and process. Call',
  'it only when you need to inspect or change the draft. For a few segment edits, call',
  '`update_cell_draft` with `segmentUpdates` containing only the ids/fields to change;',
  'use the complete `segments` array only for a wholesale rewrite.',
  'Apply changes incrementally: configure one coherent segment per update, then briefly',
  'say what changed before moving to the next. Do not batch every segment into one',
  'gigantic update unless the operator asks for a wholesale preset. The structured form',
  'refreshes after each successful update.',
  'Keep ready markers exact, prompts coherent, and every transition legal.',
  'Process flow contract:',
  SEGMENT_FLOW_GUIDE,
  'Follow-up callouts can create new requests when a segment has `followUps.enabled`;',
  'include the marker instruction in that prompt. The master only runs enabled segments',
  'for matching work: there is no idle or keep-busy hook, so standing instructions in',
  'intake apply to the first clarification turn only. If the operator asks for work when',
  'the board is empty, explain that the scheduler needs a separate idle hook.',
  'The default also includes Merge, disabled and capped at one worker; it should rebase,',
  'test, and push one request at a time before Finalize. Explain changes briefly. The',
  'operator still confirms Create cell.',
];

function ticket(request: Request): string {
  const lines = [`# ${request.title}`, '', request.body.trim() || '(no description yet)'];
  if (request.targetRepo) lines.push('', `Target repo: ${request.targetRepo}`);
  if (request.acceptanceCriteria) lines.push('', `Acceptance criteria:\n${request.acceptanceCriteria}`);
  if (request.context) lines.push('', `Context:\n${request.context}`);
  return lines.join('\n');
}

function parts(stable: readonly string[], volatile: readonly string[]): PromptParts {
  return { stable: stable.join('\n'), volatile: volatile.join('\n') };
}

/**
 * Build the first turn for one harness scope. The stable side is identical for
 * every session of that kind and must stay free of request or cell data.
 */
export function buildFirstPrompt(input: FirstTurnInput): PromptParts {
  switch (input.kind) {
    case 'groom': {
      const volatile = [ticket(input.request)];
      const extra = input.extra?.trim() ?? '';
      if (extra !== '') volatile.push('', `Additional process instructions:\n${extra}`);
      return parts(GROOM_STABLE, volatile);
    }
    case 'dispatch':
      return parts(DISPATCH_STABLE, [
        `Work on branch \`${input.request.branch ?? branchName(input.request.id)}\` in this worktree. Do not push. Do not open a change request.`,
        '',
        'Ticket:',
        '',
        ticket(input.request),
      ]);
    case 'finalize':
      return parts(FINALIZE_STABLE, [ticket(input.request)]);
    case 'kb':
      return parts(KB_STABLE, ['---', '', input.text]);
    case 'master':
    case 'summary':
      return parts(input.kind === 'master' ? MASTER_STABLE : SUMMARY_STABLE, [
        ...(input.context ? [`${input.context}\n\n---`] : ['---']),
        '',
        input.text,
      ]);
    case 'setup':
      return parts(SETUP_STABLE, ['---', '', input.text]);
  }
}

/** Join the two sides in cache order; the volatile side is never prefixed. */
export function joinPrompt(prompt: PromptParts): string {
  return prompt.volatile === '' ? prompt.stable : `${prompt.stable}\n\n${prompt.volatile}`;
}
