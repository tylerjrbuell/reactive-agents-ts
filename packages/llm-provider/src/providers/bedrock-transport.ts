import { LLMError } from "../errors.js";
import type { LLMErrors } from "../errors.js";
import type { LLMConfig } from "../llm-config.js";
import { mapProviderError } from "../provider-error.js";
import {
  makeCredentialProvider,
  resolveAwsRegion,
  systemAwsEnvironment,
  type AwsEnvironment,
  type CredentialResult,
} from "./bedrock-credentials.js";
import { signRequest } from "./bedrock-sigv4.js";

// HTTP side of the Bedrock adapter: endpoint, auth (SigV4 or Bedrock API key),
// the request, and mapping non-OK responses to the shared typed errors.

/** Bedrock Runtime endpoints that carry a model call. */
export type BedrockOperation = "invoke" | "invoke-with-response-stream";

/** Where and how a Bedrock call is sent. */
export interface BedrockTransport {
  /** Send one signed call; resolves with the response or a typed, already-mapped error. */
  readonly send: (call: {
    readonly operation: BedrockOperation;
    readonly model: string;
    readonly body: string;
    readonly signal: AbortSignal;
  }) => Promise<{ readonly ok: true; readonly response: Response } | { readonly ok: false; readonly error: LLMErrors }>;
}

/** The exception names Bedrock stream frames and HTTP errors use, with the status each stands for. */
const EXCEPTION_STATUS: Readonly<Record<string, number>> = {
  accessdeniedexception: 403,
  validationexception: 400,
  resourcenotfoundexception: 404,
  throttlingexception: 429,
  servicequotaexceededexception: 429,
  modelnotreadyexception: 429,
  modeltimeoutexception: 408,
  modelerrorexception: 424,
  modelstreamerrorexception: 424,
  internalserverexception: 500,
  serviceunavailableexception: 503,
};

/** `ThrottlingException:http://internal.amazon.com/...` (header form) -> `ThrottlingException`. */
const exceptionName = (raw: string | null | undefined): string | undefined => {
  const name = raw?.split(":")[0]?.trim();
  return name === undefined || name === "" ? undefined : name;
};

/**
 * Map a Bedrock exception (HTTP error type or stream-frame `:exception-type`)
 * to the shared typed error. A 403 here usually means model access is not
 * enabled for the account/region rather than a bad key; the message says what
 * Bedrock said and the shared mapper adds no key-env hint for this provider.
 */
export const bedrockException = (
  name: string | undefined,
  message: string,
  status: number | undefined,
  model: string,
  retryAfter?: string | null,
): LLMErrors => {
  const resolved = status ?? (name === undefined ? undefined : EXCEPTION_STATUS[name.toLowerCase()]);
  const text = name === undefined ? message : `${name}: ${message}`;
  return mapProviderError(
    {
      ...(resolved !== undefined ? { status: resolved } : {}),
      message: text,
      ...(retryAfter ? { headers: { "retry-after": retryAfter } } : {}),
    },
    "bedrock",
    model,
  );
};

const readErrorBody = async (res: Response): Promise<string> => {
  const text = await res.text().catch(() => "");
  try {
    const json = JSON.parse(text) as { message?: unknown; Message?: unknown };
    const m = json.message ?? json.Message;
    if (typeof m === "string") return m;
  } catch {
    // not JSON
  }
  return text.trim() || res.statusText || `HTTP ${res.status}`;
};

/**
 * Build the transport for one adapter instance.
 *
 * Auth: a Bedrock API key (`providerConfig.apiKey` or `AWS_BEARER_TOKEN_BEDROCK`)
 * is sent as a bearer token; otherwise requests are SigV4-signed with the AWS
 * credential chain. Endpoint: `bedrock-runtime.<region>.amazonaws.com`, or
 * `providerConfig.baseUrl` (VPC endpoint / proxy / tests).
 *
 * @param config - LLM configuration (reads `providerConfig`)
 * @param environment - AWS environment (inject fakes in tests)
 */
export const makeBedrockTransport = (
  config: typeof LLMConfig.Service,
  environment: AwsEnvironment = systemAwsEnvironment(),
): BedrockTransport => {
  const getCredentials = makeCredentialProvider(environment);
  const fail = (message: string): { ok: false; error: LLMErrors } => ({
    ok: false,
    error: new LLMError({ message, provider: "bedrock" }),
  });
  return {
    send: async ({ operation, model, body, signal }) => {
      const bearer = config.providerConfig?.apiKey ?? environment.env.AWS_BEARER_TOKEN_BEDROCK;
      const region = resolveAwsRegion(environment);
      if (region === undefined) {
        return fail(
          "No AWS region for the bedrock provider. Set AWS_REGION (or AWS_DEFAULT_REGION, or `region` in your AWS profile). " +
            "Bedrock models and prices are regional, so there is no default.",
        );
      }
      const base = (config.providerConfig?.baseUrl ?? `https://bedrock-runtime.${region}.amazonaws.com`).replace(/\/+$/, "");
      const url = `${base}/model/${encodeURIComponent(model)}/${operation}`;
      const accept = operation === "invoke" ? "application/json" : "application/vnd.amazon.eventstream";
      const baseHeaders = { "content-type": "application/json", accept };
      let headers: Record<string, string>;
      if (bearer !== undefined && bearer !== "") {
        headers = { ...baseHeaders, authorization: `Bearer ${bearer}` };
      } else {
        const creds: CredentialResult = await getCredentials();
        if (!creds.ok) return fail(creds.message);
        headers = signRequest({
          method: "POST",
          url,
          headers: baseHeaders,
          body,
          region,
          service: "bedrock",
          credentials: creds.credentials,
          now: new Date(environment.now()),
        });
      }
      try {
        const response = await fetch(url, { method: "POST", headers, body, signal });
        if (response.ok) return { ok: true, response };
        const message = await readErrorBody(response);
        return {
          ok: false,
          error: bedrockException(
            exceptionName(response.headers.get("x-amzn-errortype")),
            message,
            response.status,
            model,
            response.headers.get("retry-after"),
          ),
        };
      } catch (error) {
        return { ok: false, error: mapProviderError(error, "bedrock", model) };
      }
    },
  };
};
