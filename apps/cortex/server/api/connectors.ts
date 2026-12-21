/**
 * HTTP routes for the Curated Connector Gallery (`/api/connectors`).
 *
 * Delegates 100% to `services/connector-gallery.ts` (single shared backend
 * resource). Read-only allowlisted metadata — never exposes raw secret values.
 */
import { Elysia, t } from "elysia";
import { Effect } from "effect";
import {
  CONNECTOR_CATEGORIES,
  getConnectorGalleryItem,
  listConnectorGallery,
  type ConnectorGalleryDb,
} from "../services/connector-gallery.js";
import {
  discoverConnectorResources,
  listEnabledConnectorSummaries,
  type ConnectorResourceDiscoveryOptions,
} from "../services/connector-resource-discovery.js";

/** Create the `/api/connectors` Elysia router. */
export const connectorsRouter = (
  db: ConnectorGalleryDb,
  getConnectedNames?: () => ReadonlySet<string>,
  discoveryOpts?: ConnectorResourceDiscoveryOptions,
) =>
  new Elysia({ prefix: "/api/connectors" })
    .get("/", () => {
      const connectedServerNames = getConnectedNames?.();
      const connectors = listConnectorGallery(
        db,
        connectedServerNames ? { connectedServerNames } : {},
      );
      return { connectors, categories: CONNECTOR_CATEGORIES };
    })
    .get("/enabled", () => ({
      connectors: listEnabledConnectorSummaries(db),
    }))
    .get(
      "/:id/resources",
      async ({ params, query, set }) => {
        const q = query as Readonly<Record<string, string | undefined>>;
        const kind = q.kind?.trim() || undefined;
        const search = q.query?.trim() || undefined;
        const refresh = q.refresh === "1" || q.refresh === "true";
        const res = await Effect.runPromise(
          discoverConnectorResources(
            db,
            {
              serverIdOrName: params.id,
              ...(kind ? { kind } : {}),
              ...(search ? { query: search } : {}),
              ...(refresh ? { refresh } : {}),
            },
            discoveryOpts,
          ),
        );
        if (res.status === "not-found") {
          set.status = 404;
        }
        return res;
      },
      { params: t.Object({ id: t.String() }) },
    )
    .get(
      "/:id",
      ({ params, set }) => {
        const connectedServerNames = getConnectedNames?.();
        const connector = getConnectorGalleryItem(
          db,
          params.id,
          connectedServerNames ? { connectedServerNames } : {},
        );
        if (!connector) {
          set.status = 404;
          return { error: `Connector preset "${params.id}" not found.` };
        }
        return { connector };
      },
      { params: t.Object({ id: t.String() }) },
    );
