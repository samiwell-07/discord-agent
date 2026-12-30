import {
  type ChatInputAnswer,
  ChatInputAnswerState,
  type ChatInputAnswerValue,
  ChatInputAnswerValueKind,
  type ChatInputQuestion,
  ChatInputQuestionKind,
  type ChatInputRequest,
} from "@microsoft/agent-host-protocol";
import { UserError } from "./projects.ts";

/** Limits of a Discord form. */
const MAX_FIELDS = 5;
const MAX_OPTIONS = 25;

export interface Field {
  id: string;
  label: string;
  description?: string;
  required: boolean;
  /** Without options, the field is a text box. */
  options?: { label: string; description?: string; selected: boolean }[];
  min: number;
  max: number;
  value?: string;
}

export function renderQuestion(request: ChatInputRequest): string {
  const lines = ["**The agent has a question**"];
  const questions = request.questions ?? [];
  if (request.message) lines.push(request.message);
  for (const [index, question] of questions.entries()) {
    const text = question.message === request.message ? "" : question.message;
    if (questions.length > 1) lines.push(`**${index + 1}.** ${text || question.title || ""}`);
    else if (text && text !== question.title) lines.push(text);
    for (const { label, description, recommended } of optionsOf(question)) {
      lines.push(`- ${label}${recommended ? " (recommended)" : ""}${description ? `: ${description}` : ""}`);
    }
  }
  if (!fieldsFor(request)) lines.push("-# This one can only be answered in VS Code.");
  return lines.join("\n");
}

/** The form fields for a request, or null when a Discord form cannot show it. */
export function fieldsFor(request: ChatInputRequest): Field[] | null {
  const questions = request.questions ?? [];
  if (request.url || questions.length === 0 || questions.length > MAX_FIELDS) return null;
  if (questions.some((question) => optionsOf(question).length > MAX_OPTIONS)) return null;

  let spare = MAX_FIELDS - questions.length;
  return questions.flatMap((question, index) => {
    const options = optionsOf(question);
    const isMany = question.kind === ChatInputQuestionKind.MultiSelect;
    // Typing is only possible in a second box, so the choice itself can then be left empty.
    const canType = "allowFreeformInput" in question ? question.allowFreeformInput !== false : "options" in question;
    const typed = canType && spare > 0;
    if (typed) spare--;
    const field: Field = {
      id: `q${index}`,
      label: question.title || question.message,
      description: question.title && question.title !== question.message ? question.message : undefined,
      required: Boolean(question.required) && !typed,
      min: isMany ? (question.min ?? 1) : 1,
      max: isMany ? Math.min(question.max ?? options.length, options.length) : 1,
      ...(options.length > 0 && {
        options: options.map(({ label, description, recommended }) => ({
          label,
          description,
          selected: !isMany && Boolean(recommended),
        })),
      }),
      ...("defaultValue" in question && options.length === 0 && { value: String(question.defaultValue ?? "") }),
    };
    if (!typed) return [field];
    // A preselected choice would hide that the typed answer is used instead.
    field.options = field.options?.map((option) => ({ ...option, selected: false }));
    return [field, { id: `q${index}t`, label: "Or type your own answer", required: false, min: 0, max: 1 }];
  });
}

/** Turns what was filled in, by field, into the agent's answers. */
export function answersFrom(
  request: ChatInputRequest,
  values: ReadonlyMap<string, readonly string[]>,
): Record<string, ChatInputAnswer> {
  const answers: Record<string, ChatInputAnswer> = {};
  for (const [index, question] of (request.questions ?? []).entries()) {
    const typed = values.get(`q${index}t`)?.[0]?.trim();
    const value = valueOf(question, values.get(`q${index}`) ?? [], typed);
    if (!value && question.required) throw new UserError(`Please answer: ${question.title || question.message}`);
    answers[question.id] = value
      ? { state: ChatInputAnswerState.Submitted, value }
      : { state: ChatInputAnswerState.Skipped };
  }
  return answers;
}

function valueOf(
  question: ChatInputQuestion,
  filled: readonly string[],
  typed: string | undefined,
): ChatInputAnswerValue | undefined {
  const freeform = typed ? { freeformValues: [typed] } : {};
  const text = filled[0]?.trim();
  switch (question.kind) {
    case ChatInputQuestionKind.SingleSelect: {
      if (typed) return { kind: ChatInputAnswerValueKind.Selected, value: "", ...freeform };
      const option = text ? question.options[Number(text)] : undefined;
      return option && { kind: ChatInputAnswerValueKind.Selected, value: option.id };
    }
    case ChatInputQuestionKind.MultiSelect: {
      const ids = filled.flatMap((position) => question.options[Number(position)]?.id ?? []);
      if (ids.length === 0 && !typed) return undefined;
      return { kind: ChatInputAnswerValueKind.SelectedMany, value: ids, ...freeform };
    }
    case ChatInputQuestionKind.Boolean:
      return text ? { kind: ChatInputAnswerValueKind.Boolean, value: text === "0" } : undefined;
    case ChatInputQuestionKind.Number:
    case ChatInputQuestionKind.Integer: {
      if (!text) return undefined;
      const value = Number(text.replace(",", "."));
      const isWhole = question.kind === ChatInputQuestionKind.Number || Number.isInteger(value);
      if (!Number.isFinite(value) || !isWhole) {
        throw new UserError(`"${text}" is not a ${isWhole ? "number" : "whole number"}. Press Answer to try again.`);
      }
      return { kind: ChatInputAnswerValueKind.Number, value };
    }
    default:
      return text ? { kind: ChatInputAnswerValueKind.Text, value: text } : undefined;
  }
}

function optionsOf(question: ChatInputQuestion): { label: string; description?: string; recommended?: boolean }[] {
  if (question.kind === ChatInputQuestionKind.Boolean) return [{ label: "Yes" }, { label: "No" }];
  return "options" in question ? question.options : [];
}
