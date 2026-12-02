/**
 * Headless rules of a question card: the prompt an agent app shows when a run is paused on
 * `request_user_input` (the agent asks the person something). The reply control follows the
 * question's kind: yes/no, options, form fields or free text; a structured ask (several typed
 * questions) is handled by `./structured-questions`. No DOM, no framework, no request: the host
 * sends the answer.
 */

/** The question a card is about. Matches the stream's `InteractionRequested` event. */
export interface QuestionRequest {
  readonly runId: string;
  readonly interactionId: string;
  /** `form` | `choice` | `confirmation`; anything else gets a free-text reply box. */
  readonly kind: string;
  readonly prompt: string;
  readonly schema: unknown;
}

/** One field of a `form` question. */
export interface InteractionField {
  readonly name: string;
  readonly label: string;
  readonly type: "text" | "number" | "boolean";
  readonly required: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The options of a `choice` question (`schema.options`, non-blank strings only). */
export function choiceOptions(schema: unknown): string[] {
  const options = isRecord(schema) ? schema.options : undefined;
  return Array.isArray(options) ? options.filter((o): o is string => typeof o === "string" && o.trim() !== "") : [];
}

/** The fields of a `form` question (`schema.fields`); unnamed fields are skipped, a missing label reads as the name. */
export function formFields(schema: unknown): InteractionField[] {
  const fields = isRecord(schema) ? schema.fields : undefined;
  if (!Array.isArray(fields)) return [];
  return fields.filter(isRecord).flatMap((f): InteractionField[] => {
    if (typeof f.name !== "string" || f.name.trim() === "") return [];
    const type = f.type === "number" || f.type === "boolean" ? f.type : "text";
    return [{ name: f.name, label: typeof f.label === "string" && f.label !== "" ? f.label : f.name, type, required: f.required === true }];
  });
}

/** How the reply box renders: the kind's own control, or free text when the schema gives nothing to pick. */
export type ReplyControl = "confirmation" | "choice" | "form" | "text";

/** The reply control for a question. */
export function replyControl(p: Pick<QuestionRequest, "kind" | "schema">): ReplyControl {
  if (p.kind === "confirmation") return "confirmation";
  if (p.kind === "choice" && choiceOptions(p.schema).length > 0) return "choice";
  if (p.kind === "form" && formFields(p.schema).length > 0) return "form";
  return "text";
}

/**
 * The value a filled form sends: numbers as numbers, booleans as booleans, blank optional fields
 * left out. `missing` names (by label) the required fields that are still blank.
 */
export function formValue(
  fields: readonly InteractionField[],
  draft: Readonly<Record<string, string | boolean>>,
): { readonly value: Record<string, string | number | boolean>; readonly missing: string[] } {
  const value: Record<string, string | number | boolean> = {};
  const missing: string[] = [];
  for (const f of fields) {
    const raw = draft[f.name];
    if (f.type === "boolean") {
      value[f.name] = raw === true;
      continue;
    }
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text === "") {
      if (f.required) missing.push(f.label);
      continue;
    }
    const n = Number(text);
    value[f.name] = f.type === "number" && Number.isFinite(n) ? n : text;
  }
  return { value, missing };
}

/** What a question card has in flight: the answer, or a Dismiss decision. */
export type QuestionBusy = "reply" | "dismiss";

/** The controls a question card shows: the decision is on its way, or the reply controls. */
export const questionCardMode = (busy: QuestionBusy | undefined): "busy" | "reply" => (busy === undefined ? "reply" : "busy");

/** The trimmed free-text answer, or `undefined` when it is blank (nothing to send). */
export const freeTextAnswer = (text: string): string | undefined => (text.trim() === "" ? undefined : text.trim());
