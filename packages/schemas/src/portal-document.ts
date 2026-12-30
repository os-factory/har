import { z } from 'zod';

/**
 * What a portal says about itself to the CLI: a small public JSON document at a
 * fixed path of its origin, read before logging in, without a credential.
 */
export const PORTAL_DOCUMENT_PATH = '/.well-known/har.json';
export const PORTAL_DOCUMENT_VERSION = 1;

export const PortalDocumentSchema = z.object({
  version: z.literal(PORTAL_DOCUMENT_VERSION),
  /** Base URL of the portal's API; the ingest routes are under its `/api/har/ingest`. */
  apiBaseUrl: z.string().min(1),
});
export type PortalDocument = z.infer<typeof PortalDocumentSchema>;
