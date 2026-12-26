/**
 * The state a chat session keeps beside its turns, so a session rebuilt from storage (server
 * restart, eviction) picks up where it left off: the to-do list and plan (`chat-session-plan.ts`)
 * and the tools earlier turns discovered or used (`AgentSession.carriedTools()`,
 * `db/chat-carried-tools-queries.ts`). Without the carried tools a rebuilt session hid a tool the
 * conversation already used, and the model ran `discover-tools` again to find it. The framework owns
 * what is carried (order, the newest-20 cap, pruning names a run may not use); Cortex only stores it.
 */
import type { PlanFinding } from "@reactive-agents/core";
import {
  getChatActivatedSkills,
  getChatCarriedTools,
  setChatActivatedSkills,
  setChatCarriedTools,
} from "../db/chat-carried-tools-queries.js";
import { getChatTodo, setChatTodo, type StoredTodoItem } from "../db/chat-queries.js";
import { planSeedOf } from "./chat-session-plan.js";

type Db = Parameters<typeof setChatTodo>[0];

/** What a (re)built session seeds from: the stored to-do list, plan findings, carried tools and activated skills, each only when non-empty. Spread into `agent.session(...)`. */
export function sessionStateSeedOf(db: Db, sessionId: string): {
  initialTodo?: StoredTodoItem[];
  initialPlanFindings?: readonly PlanFinding[];
  initialCarriedTools?: readonly string[];
  initialActivatedSkills?: readonly string[];
} {
  const initialCarriedTools = getChatCarriedTools(db, sessionId);
  const initialActivatedSkills = getChatActivatedSkills(db, sessionId);
  return {
    ...planSeedOf(db, sessionId),
    ...(initialCarriedTools.length > 0 ? { initialCarriedTools } : {}),
    ...(initialActivatedSkills.length > 0 ? { initialActivatedSkills } : {}),
  };
}

/** Store the tools and activated skills the live session carries into its next turn (after each turn). No live session, nothing to store. */
export function persistCarriedTools(
  db: Db,
  sessionId: string,
  session: { carriedTools(): readonly string[]; activatedSkills?(): readonly string[] } | undefined,
): void {
  if (!session) return;
  setChatCarriedTools(db, sessionId, session.carriedTools());
  if (typeof session.activatedSkills === "function") {
    setChatActivatedSkills(db, sessionId, session.activatedSkills());
  }
}

/** A cleared conversation keeps neither its to-do list, nor the tools it used, nor its activated skills. */
export function clearSessionState(db: Db, sessionId: string): void {
  setChatTodo(db, sessionId, []);
  setChatCarriedTools(db, sessionId, []);
  setChatActivatedSkills(db, sessionId, []);
}

/** A fork starts with its source's to-do list, carried tools and activated skills. */
export function copySessionState(db: Db, fromSessionId: string, toSessionId: string): void {
  setChatTodo(db, toSessionId, getChatTodo(db, fromSessionId));
  setChatCarriedTools(db, toSessionId, getChatCarriedTools(db, fromSessionId));
  setChatActivatedSkills(db, toSessionId, getChatActivatedSkills(db, fromSessionId));
}
