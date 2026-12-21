/**
 * HTTP routes for the Curated Connector Gallery (`/api/connectors`).
 *
 * Delegates 100% to `services/connector-gallery.ts` (single shared backend
 * resource). Read-only allowlisted metadata — never exposes raw secret values.
 */
import { Elysia, t } from "elysia";
import {
  CONNECTOR_CATEGORIES,
  getConnectorGalleryItem,
  listConnectorGallery,
  type ConnectorGalleryDb,
} from "../services/connector-gallery.js";

/** Create the `/api/connectors` Elysia router. */
export const connectorsRouter = (
  db: ConnectorGalleryDb,
  getConnectedNames?: () => ReadonlySet<string>,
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
