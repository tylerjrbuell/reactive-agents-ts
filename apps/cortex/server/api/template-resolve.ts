import { Elysia, t } from "elysia";
import { resolveTemplate, type VariableDef } from "../services/resolve-template.js";
import { runtimeScopes } from "../services/global-variables.js";

/**
 * Live-preview endpoint: the UI delegates to the one server resolver, with the same scope chain a run
 * uses (global variables, then built-ins). `resolvedFrom` says which layer satisfied each token and
 * `resolvedTypes` carries a global's declared type. `{{secret.X}}` tokens always come back unresolved:
 * a secret is substituted only inside the server at build time.
 */
export const templateResolveRouter = () =>
  new Elysia({ prefix: "/api/template" }).post(
    "/resolve",
    ({ body }) => {
      const b = body as {
        payload: unknown;
        variables?: VariableDef[];
        values?: Record<string, string | number>;
        agentName?: string;
        workspace?: string;
      };
      const { value, unresolved, resolvedFrom, resolvedTypes } = resolveTemplate(
        b.payload,
        b.variables ?? [],
        b.values ?? {},
        runtimeScopes({ agentName: b.agentName, workspace: b.workspace }),
      );
      return { resolved: value, unresolved, resolvedFrom, resolvedTypes };
    },
    {
      body: t.Object({
        payload: t.Unknown(),
        variables: t.Optional(t.Array(t.Unknown())),
        values: t.Optional(t.Record(t.String(), t.Union([t.String(), t.Number()]))),
        agentName: t.Optional(t.String()),
        workspace: t.Optional(t.String()),
      }),
    },
  );
