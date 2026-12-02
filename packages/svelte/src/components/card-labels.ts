/** Every visible string of the `ApprovalCard`, so a host can translate or reword it. Pass any subset as `labels`. */
export interface ApprovalCardLabels {
  /** The status line at the top. */
  heading: string;
  /** Before the tool name, when the agent itself asks. */
  agentWants: string;
  /** Before the tool name, after the sub-agent's name. */
  subAgentWants: string;
  /** A sentence after the tool name ("" for none). */
  detail: string;
  approve: string;
  deny: string;
  /** The Dismiss button (it hides the card, or sends a Dismiss decision: the host chose). */
  dismiss: string;
  /** Leaves the deny-reason row. */
  back: string;
  /** The line beside the buttons ("" for none). */
  note: string;
  reasonPlaceholder: string;
  reasonLabel: string;
  /** Status while an Approve is on its way. */
  busyApprove: string;
  busyDeny: string;
  busyDismiss: string;
  showFull: string;
  showSummary: string;
}

/** English defaults for {@link ApprovalCardLabels}. */
export const DEFAULT_APPROVAL_LABELS: ApprovalCardLabels = {
  heading: "Waiting on you",
  agentWants: "The agent wants to run",
  subAgentWants: "wants to run",
  detail: "",
  approve: "Approve",
  deny: "Deny",
  dismiss: "Dismiss",
  back: "Back",
  note: "The run is paused here until you decide.",
  reasonPlaceholder: "Tell the agent why (optional)",
  reasonLabel: "Reason for denying",
  busyApprove: "Running the tool…",
  busyDeny: "Sending the denial…",
  busyDismiss: "Dismissing…",
  showFull: "Show full parameters",
  showSummary: "Show summary",
};

/** Every visible string of the `QuestionCard`, so a host can translate or reword it. Pass any subset as `labels`. */
export interface QuestionCardLabels {
  heading: string;
  dismiss: string;
  /** The line beside the Dismiss button ("" for none). */
  note: string;
  busyReply: string;
  busyDismiss: string;
  yes: string;
  no: string;
  /** Submit button of a form or of the free-text box. */
  send: string;
  /** Submit button of a structured form. */
  sendAnswers: string;
  textPlaceholder: string;
  /** Placeholder of the free-text box beside yes/no or options. */
  otherPlaceholder: string;
  textLabel: string;
  /** "Fill in a, b" before the missing field names. */
  fillIn: string;
  optionalSuffix: string;
  noAnswer: string;
  choose: string;
  somethingElse: string;
  orSomethingElse: string;
}

/** English defaults for {@link QuestionCardLabels}. */
export const DEFAULT_QUESTION_LABELS: QuestionCardLabels = {
  heading: "The agent asks you",
  dismiss: "Dismiss",
  note: "The run is paused here until you answer.",
  busyReply: "Sending your answer…",
  busyDismiss: "Dismissing…",
  yes: "Yes",
  no: "No",
  send: "Send answer",
  sendAnswers: "Send answers",
  textPlaceholder: "Type your answer",
  otherPlaceholder: "Or type a different answer",
  textLabel: "Your answer",
  fillIn: "Fill in",
  optionalSuffix: "(optional)",
  noAnswer: "No answer",
  choose: "Choose",
  somethingElse: "Something else",
  orSomethingElse: "Or type something else",
};

/** Every visible string of the `ListField`. Pass any subset as `labels`. */
export interface ListFieldLabels {
  add: string;
  /** Accessible name of the entry box. */
  entry: string;
  /** Placeholder of the entry box. */
  placeholder: string;
  /** Accessible name of the list. */
  list: string;
  /** "Remove" before the entry text. */
  remove: string;
  /** After the entry text: "<entry> is already listed." */
  alreadyListed: string;
}

/** English defaults for {@link ListFieldLabels}. */
export const DEFAULT_LIST_FIELD_LABELS: ListFieldLabels = {
  add: "Add",
  entry: "New entry",
  placeholder: "Add, then Enter",
  list: "Entries",
  remove: "Remove",
  alreadyListed: "is already listed.",
};
