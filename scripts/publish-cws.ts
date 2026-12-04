import { readFile } from "node:fs/promises";
import path from "node:path";

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const CWS_UPLOAD_ORIGIN = "https://chromewebstore.googleapis.com/upload/v2";
const CWS_API_ORIGIN = "https://chromewebstore.googleapis.com/v2";
const SUCCESSFUL_PUBLISH_STATES = new Set([
  "PENDING_REVIEW",
  "STAGED",
  "PUBLISHED",
  "PUBLISHED_TO_TESTERS",
]);

export interface CwsConfig {
  publisherId: string;
  extensionId: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export type CwsConfigValidation =
  | { status: "unconfigured" }
  | { status: "invalid"; errors: string[] }
  | { status: "ready"; config: CwsConfig };

const REQUIRED_ENV_KEYS = [
  "CWS_PUBLISHER_ID",
  "CWS_EXTENSION_ID",
  "CWS_CLIENT_ID",
  "CWS_CLIENT_SECRET",
  "CWS_REFRESH_TOKEN",
] as const;

export function validateCwsConfig(
  env: Record<string, string | undefined>,
): CwsConfigValidation {
  const values = {
    CWS_PUBLISHER_ID: env.CWS_PUBLISHER_ID?.trim() ?? "",
    CWS_EXTENSION_ID: env.CWS_EXTENSION_ID?.trim() ?? "",
    CWS_CLIENT_ID: env.CWS_CLIENT_ID?.trim() ?? "",
    CWS_CLIENT_SECRET: env.CWS_CLIENT_SECRET?.trim() ?? "",
    CWS_REFRESH_TOKEN: env.CWS_REFRESH_TOKEN?.trim() ?? "",
  };

  const presentCount = REQUIRED_ENV_KEYS.filter((k) => values[k].length > 0).length;
  if (presentCount === 0) {
    return { status: "unconfigured" };
  }

  const errors: string[] = [];
  for (const key of REQUIRED_ENV_KEYS) {
    if (!values[key]) {
      errors.push(`Missing required environment variable: ${key}`);
    }
  }
  if (values.CWS_EXTENSION_ID && !/^[a-p]{32}$/.test(values.CWS_EXTENSION_ID)) {
    errors.push("CWS_EXTENSION_ID must be 32 lowercase letters (a-p).");
  }
  if (values.CWS_PUBLISHER_ID && !/^[A-Za-z0-9._-]+$/.test(values.CWS_PUBLISHER_ID)) {
    errors.push("CWS_PUBLISHER_ID contains unsupported characters.");
  }

  if (errors.length > 0) {
    return { status: "invalid", errors };
  }

  return {
    status: "ready",
    config: {
      publisherId: values.CWS_PUBLISHER_ID,
      extensionId: values.CWS_EXTENSION_ID,
      clientId: values.CWS_CLIENT_ID,
      clientSecret: values.CWS_CLIENT_SECRET,
      refreshToken: values.CWS_REFRESH_TOKEN,
    },
  };
}

export interface PublishOptions {
  skipPublish?: boolean;
  publishType?: "DEFAULT_PUBLISH" | "STAGED_PUBLISH";
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

export interface PublishResult {
  itemId: string;
  crxVersion: string | null;
  uploadState: string;
  publishState: string;
}

async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = (await res.text()).trim();
    return text.slice(0, 600);
  } catch {
    return "";
  }
}

async function exchangeRefreshToken(
  config: CwsConfig,
  fetchFn: typeof fetch,
): Promise<string> {
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: config.refreshToken,
    grant_type: "refresh_token",
  });
  const res = await fetchFn(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) {
    const detail = await readErrorBody(res);
    throw new Error(`OAuth token refresh failed (${res.status}): ${detail}`);
  }
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error("OAuth token response did not include access_token.");
  }
  return data.access_token;
}

export async function publishToChromeWebStore(
  config: CwsConfig,
  zipBytes: Uint8Array,
  options: PublishOptions = {},
): Promise<PublishResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const sleepFn = options.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const maxPollAttempts = options.maxPollAttempts ?? 24;
  const publishType = options.publishType ?? "DEFAULT_PUBLISH";

  const resourceName = `publishers/${encodeURIComponent(config.publisherId)}/items/${encodeURIComponent(config.extensionId)}`;
  const accessToken = await exchangeRefreshToken(config, fetchFn);

  const uploadRes = await fetchFn(`${CWS_UPLOAD_ORIGIN}/${resourceName}:upload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/zip",
    },
    body: new Uint8Array(zipBytes),
  });
  if (!uploadRes.ok) {
    const detail = await readErrorBody(uploadRes);
    throw new Error(`Chrome Web Store upload failed (${uploadRes.status}): ${detail}`);
  }

  const uploadJson = (await uploadRes.json()) as {
    itemId?: string;
    crxVersion?: string;
    uploadState?: string;
  };
  let uploadState = uploadJson.uploadState ?? "UPLOAD_STATE_UNSPECIFIED";
  const crxVersion = uploadJson.crxVersion ?? null;

  if (uploadState === "IN_PROGRESS") {
    for (let attempt = 1; attempt <= maxPollAttempts; attempt++) {
      await sleepFn(pollIntervalMs);
      const statusRes = await fetchFn(`${CWS_API_ORIGIN}/${resourceName}:fetchStatus`, {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!statusRes.ok) {
        const detail = await readErrorBody(statusRes);
        throw new Error(`Chrome Web Store fetchStatus failed (${statusRes.status}): ${detail}`);
      }
      const statusJson = (await statusRes.json()) as { lastAsyncUploadState?: string };
      uploadState = statusJson.lastAsyncUploadState ?? uploadState;
      if (uploadState !== "IN_PROGRESS") break;
    }
  }

  if (uploadState !== "SUCCEEDED") {
    throw new Error(`Chrome Web Store upload did not succeed (uploadState=${uploadState}).`);
  }

  if (options.skipPublish) {
    return {
      itemId: uploadJson.itemId ?? config.extensionId,
      crxVersion,
      uploadState,
      publishState: "SKIPPED",
    };
  }

  const publishRes = await fetchFn(`${CWS_API_ORIGIN}/${resourceName}:publish`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ publishType }),
  });
  if (!publishRes.ok) {
    const detail = await readErrorBody(publishRes);
    throw new Error(`Chrome Web Store publish failed (${publishRes.status}): ${detail}`);
  }
  const publishJson = (await publishRes.json()) as { state?: string };
  const publishState = typeof publishJson.state === "string" ? publishJson.state : "";
  if (!SUCCESSFUL_PUBLISH_STATES.has(publishState)) {
    throw new Error(
      `Chrome Web Store publish did not succeed (state=${publishState || "MISSING"}).`,
    );
  }

  return {
    itemId: uploadJson.itemId ?? config.extensionId,
    crxVersion,
    uploadState,
    publishState,
  };
}

function parseArgs(argv: string[]) {
  let zipPath = path.resolve(import.meta.dir, "../dist/tabcurb-extension.zip");
  let allowUnconfigured = false;
  let skipPublish = false;
  let staged = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--zip") {
      const next = argv[++i];
      if (!next) throw new Error("--zip requires a file path.");
      zipPath = path.resolve(next);
    } else if (arg === "--allow-unconfigured") {
      allowUnconfigured = true;
    } else if (arg === "--skip-publish") {
      skipPublish = true;
    } else if (arg === "--staged") {
      staged = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: bun run scripts/publish-cws.ts [--zip <path>] [--allow-unconfigured] [--skip-publish] [--staged] [--dry-run]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { zipPath, allowUnconfigured, skipPublish, staged, dryRun };
}

if (import.meta.main) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const validation = validateCwsConfig(process.env);
    if (validation.status === "unconfigured") {
      if (args.allowUnconfigured) {
        console.log("::notice::Chrome Web Store secrets are not configured; skipping CWS upload.");
        process.exit(0);
      }
      console.error(
        "Error: Chrome Web Store secrets are not configured. Set CWS_PUBLISHER_ID, CWS_EXTENSION_ID, CWS_CLIENT_ID, CWS_CLIENT_SECRET, and CWS_REFRESH_TOKEN.",
      );
      process.exit(1);
    }
    if (validation.status === "invalid") {
      for (const err of validation.errors) console.error(`Error: ${err}`);
      process.exit(1);
    }

    const zipBytes = new Uint8Array(await readFile(args.zipPath));
    if (zipBytes.byteLength < 22 || zipBytes[0] !== 0x50 || zipBytes[1] !== 0x4b) {
      throw new Error(`Invalid ZIP archive: ${args.zipPath}`);
    }

    if (args.dryRun) {
      console.log(
        `Dry run OK: ${args.zipPath} (${zipBytes.byteLength} bytes) -> item ${validation.config.extensionId}`,
      );
      process.exit(0);
    }

    const result = await publishToChromeWebStore(validation.config, zipBytes, {
      skipPublish: args.skipPublish,
      publishType: args.staged ? "STAGED_PUBLISH" : "DEFAULT_PUBLISH",
    });
    console.log(
      `Chrome Web Store release submitted: item=${result.itemId} version=${result.crxVersion ?? "unknown"} upload=${result.uploadState} publish=${result.publishState}`,
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
