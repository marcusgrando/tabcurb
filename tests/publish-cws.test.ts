import { describe, expect, test } from "bun:test";
import {
  publishToChromeWebStore,
  validateCwsConfig,
  type CwsConfig,
} from "../scripts/publish-cws.ts";

const VALID_ENV = {
  CWS_PUBLISHER_ID: "pub-1234-5678",
  CWS_EXTENSION_ID: "abcdefghijklmnopabcdefghijklmnop",
  CWS_CLIENT_ID: "client-id.apps.googleusercontent.com",
  CWS_CLIENT_SECRET: "client-secret",
  CWS_REFRESH_TOKEN: "1//refresh-token",
};

describe("validateCwsConfig", () => {
  test("reports unconfigured when all 5 CWS variables are unset", () => {
    expect(validateCwsConfig({})).toEqual({ status: "unconfigured" });
    expect(
      validateCwsConfig({
        CWS_PUBLISHER_ID: "  ",
        CWS_EXTENSION_ID: "",
      }),
    ).toEqual({ status: "unconfigured" });
  });

  test("rejects partially configured credentials and malformed IDs", () => {
    const partial = validateCwsConfig({ CWS_EXTENSION_ID: VALID_ENV.CWS_EXTENSION_ID });
    expect(partial.status).toBe("invalid");
    if (partial.status === "invalid") {
      expect(partial.errors.join(" ")).toContain("CWS_PUBLISHER_ID");
      expect(partial.errors.join(" ")).toContain("CWS_REFRESH_TOKEN");
    }

    const badExt = validateCwsConfig({ ...VALID_ENV, CWS_EXTENSION_ID: "not-a-valid-id" });
    expect(badExt.status).toBe("invalid");

    const badPub = validateCwsConfig({ ...VALID_ENV, CWS_PUBLISHER_ID: "../evil" });
    expect(badPub.status).toBe("invalid");
  });

  test("accepts valid configuration", () => {
    const res = validateCwsConfig(VALID_ENV);
    expect(res.status).toBe("ready");
    if (res.status === "ready") {
      expect(res.config.publisherId).toBe(VALID_ENV.CWS_PUBLISHER_ID);
      expect(res.config.extensionId).toBe(VALID_ENV.CWS_EXTENSION_ID);
    }
  });
});

describe("publishToChromeWebStore", () => {
  const config: CwsConfig = {
    publisherId: VALID_ENV.CWS_PUBLISHER_ID,
    extensionId: VALID_ENV.CWS_EXTENSION_ID,
    clientId: VALID_ENV.CWS_CLIENT_ID,
    clientSecret: VALID_ENV.CWS_CLIENT_SECRET,
    refreshToken: VALID_ENV.CWS_REFRESH_TOKEN,
  };

  test("exchanges token, uploads zip, polls IN_PROGRESS status, and submits publish", async () => {
    const calls: Array<{ url: string; method: string; auth?: string; body?: unknown }> = [];
    let statusPolls = 0;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      calls.push({ url, method, auth: headers.get("authorization") ?? undefined, body: init?.body });

      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "ya29.test-token", token_type: "Bearer" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith(":upload")) {
        return new Response(
          JSON.stringify({
            name: `publishers/${config.publisherId}/items/${config.extensionId}`,
            itemId: config.extensionId,
            crxVersion: "0.11.1",
            uploadState: "IN_PROGRESS",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith(":fetchStatus")) {
        statusPolls++;
        return new Response(
          JSON.stringify({
            itemId: config.extensionId,
            lastAsyncUploadState: statusPolls >= 2 ? "SUCCEEDED" : "IN_PROGRESS",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith(":publish")) {
        return new Response(
          JSON.stringify({
            name: `publishers/${config.publisherId}/items/${config.extensionId}`,
            itemId: config.extensionId,
            state: "PENDING_REVIEW",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await publishToChromeWebStore(config, new Uint8Array([80, 75, 5, 6]), {
      fetchImpl: fakeFetch,
      sleepImpl: async () => {},
      pollIntervalMs: 1,
      maxPollAttempts: 5,
    });

    expect(result).toEqual({
      itemId: config.extensionId,
      crxVersion: "0.11.1",
      uploadState: "SUCCEEDED",
      publishState: "PENDING_REVIEW",
    });
    expect(statusPolls).toBe(2);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://oauth2.googleapis.com/token",
      `POST https://chromewebstore.googleapis.com/upload/v2/publishers/${config.publisherId}/items/${config.extensionId}:upload`,
      `GET https://chromewebstore.googleapis.com/v2/publishers/${config.publisherId}/items/${config.extensionId}:fetchStatus`,
      `GET https://chromewebstore.googleapis.com/v2/publishers/${config.publisherId}/items/${config.extensionId}:fetchStatus`,
      `POST https://chromewebstore.googleapis.com/v2/publishers/${config.publisherId}/items/${config.extensionId}:publish`,
    ]);
    expect(calls[1]?.auth).toBe("Bearer ya29.test-token");
    expect(calls[4]?.body).toBe(JSON.stringify({ publishType: "DEFAULT_PUBLISH" }));
  });

  test("supports skipPublish and fails cleanly when uploadState is FAILED", async () => {
    const skipFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "ya29.test" }), { status: 200 });
      }
      if (url.endsWith(":upload")) {
        return new Response(JSON.stringify({ itemId: config.extensionId, crxVersion: "0.11.1", uploadState: "SUCCEEDED" }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    const draftResult = await publishToChromeWebStore(config, new Uint8Array([80, 75, 5, 6]), {
      skipPublish: true,
      fetchImpl: skipFetch,
    });
    expect(draftResult.publishState).toBe("SKIPPED");

    const failFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "ya29.test" }), { status: 200 });
      }
      return new Response(JSON.stringify({ itemId: config.extensionId, uploadState: "FAILED" }), { status: 200 });
    }) as typeof fetch;

    await expect(
      publishToChromeWebStore(config, new Uint8Array([80, 75, 5, 6]), { fetchImpl: failFetch }),
    ).rejects.toThrow(/FAILED/);
  });

  test("rejects REJECTED, CANCELLED, missing, and unknown publish states", async () => {
    for (const badBody of [
      { itemId: config.extensionId, state: "REJECTED" },
      { itemId: config.extensionId, state: "CANCELLED" },
      { itemId: config.extensionId, state: "ITEM_STATE_UNSPECIFIED" },
      { itemId: config.extensionId, state: "UNKNOWN_STATE" },
      { itemId: config.extensionId },
    ]) {
      const badPublishFetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "https://oauth2.googleapis.com/token") {
          return new Response(JSON.stringify({ access_token: "ya29.test" }), { status: 200 });
        }
        if (url.endsWith(":upload")) {
          return new Response(
            JSON.stringify({ itemId: config.extensionId, crxVersion: "0.12.0", uploadState: "SUCCEEDED" }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify(badBody), { status: 200 });
      }) as typeof fetch;

      await expect(
        publishToChromeWebStore(config, new Uint8Array([80, 75, 5, 6]), { fetchImpl: badPublishFetch }),
      ).rejects.toThrow(/publish did not succeed/i);
    }
  });
});
