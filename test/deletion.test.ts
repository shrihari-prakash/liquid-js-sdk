import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";

import { createLiquidClient } from "../src/index.js";

interface RecordedFetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function mockFetch(
  responses: Array<{ status?: number; ok?: boolean; body?: unknown }>
): { calls: RecordedFetchCall[]; restore: () => void } {
  const originalFetch = globalThis.fetch;
  const calls: RecordedFetchCall[] = [];
  let index = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const entries =
        init.headers instanceof Headers
          ? Array.from(init.headers.entries())
          : Array.isArray(init.headers)
          ? init.headers
          : Object.entries(init.headers);
      for (const [k, v] of entries) {
        headers[k.toLowerCase()] = String(v);
      }
    }

    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
    });

    const spec = responses[index++] ?? responses[responses.length - 1];
    const status = spec.status ?? 200;
    const ok = spec.ok ?? (status >= 200 && status < 300);

    return {
      status,
      ok,
      json: async () => spec.body,
    } as Response;
  }) as typeof fetch;

  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

describe("Account Deletion APIs", () => {
  let restoreFetch: (() => void) | undefined;

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
  });

  it("deletes own account via DELETE /user/me without body when params omitted", async () => {
    const mock = mockFetch([{ body: { ok: 1, data: { permanent: false } } }]);
    restoreFetch = mock.restore;

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "tok_user",
    });

    const res = await liquid.users.deleteMe();
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, { permanent: false });
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].method, "DELETE");
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/me");
    assert.equal(mock.calls[0].headers["authorization"], "Bearer tok_user");
    assert.equal(mock.calls[0].body, undefined);
  });

  it("deletes own account via DELETE /user/me with currentPassword", async () => {
    const mock = mockFetch([{ body: { ok: 1, data: { permanent: true } } }]);
    restoreFetch = mock.restore;

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "tok_user",
    });

    const res = await liquid.users.deleteMe({ currentPassword: "secret-password" });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, { permanent: true });
    assert.equal(mock.calls[0].method, "DELETE");
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/me");
    assert.deepEqual(JSON.parse(mock.calls[0].body ?? "{}"), {
      currentPassword: "secret-password",
    });
  });

  for (const [label, prefix, accessor] of [
    ["Client", "/user/client-api", (c: ReturnType<typeof createLiquidClient>) => c.client.users],
    ["Admin", "/user/admin-api", (c: ReturnType<typeof createLiquidClient>) => c.admin.users],
  ] as const) {
    it(`${label}: deletes user via DELETE ${prefix}/delete`, async () => {
      const mock = mockFetch([{ body: { ok: 1, data: { permanent: false } } }]);
      restoreFetch = mock.restore;

      const liquid = createLiquidClient({
        baseUrl: "https://auth.example.com",
        getAccessToken: () => "tok_priv",
      });

      const res = await accessor(liquid).delete({ target: "user_1", permanent: false });
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, { permanent: false });
      assert.equal(mock.calls[0].method, "DELETE");
      assert.equal(mock.calls[0].url, `https://auth.example.com${prefix}/delete`);
      assert.deepEqual(JSON.parse(mock.calls[0].body ?? "{}"), {
        target: "user_1",
        permanent: false,
      });
    });

    it(`${label}: permanently deletes user via DELETE ${prefix}/permanent-delete`, async () => {
      const mock = mockFetch([{ body: { ok: 1, data: { permanent: true } } }]);
      restoreFetch = mock.restore;

      const liquid = createLiquidClient({
        baseUrl: "https://auth.example.com",
        getAccessToken: () => "tok_priv",
      });

      const res = await accessor(liquid).permanentDelete({ target: "user_1" });
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, { permanent: true });
      assert.equal(mock.calls[0].method, "DELETE");
      assert.equal(mock.calls[0].url, `https://auth.example.com${prefix}/permanent-delete`);
      assert.deepEqual(JSON.parse(mock.calls[0].body ?? "{}"), { target: "user_1" });
    });

    it(`${label}: gets single deleted status via GET ${prefix}/deleted-status/:userId`, async () => {
      const mock = mockFetch([
        { body: { ok: 1, data: { permanentlyDeleted: true, deletedAt: "2026-12-15T00:00:00.000Z" } } },
      ]);
      restoreFetch = mock.restore;

      const liquid = createLiquidClient({
        baseUrl: "https://auth.example.com",
        getAccessToken: () => "tok_priv",
      });

      const res = await accessor(liquid).getDeletedStatus({ userId: "user_1" });
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, {
        permanentlyDeleted: true,
        deletedAt: "2026-12-15T00:00:00.000Z",
      });
      assert.equal(mock.calls[0].method, "GET");
      assert.equal(mock.calls[0].url, `https://auth.example.com${prefix}/deleted-status/user_1`);
    });

    it(`${label}: gets batch deleted status via POST ${prefix}/deleted-status`, async () => {
      const mock = mockFetch([
        {
          body: {
            ok: 1,
            data: {
              results: {
                user_1: { permanentlyDeleted: true, deletedAt: "2026-12-15T00:00:00.000Z" },
                user_2: { permanentlyDeleted: false, deletedAt: null },
              },
            },
          },
        },
      ]);
      restoreFetch = mock.restore;

      const liquid = createLiquidClient({
        baseUrl: "https://auth.example.com",
        getAccessToken: () => "tok_priv",
      });

      const res = await accessor(liquid).getDeletedStatusBatch({ targets: ["user_1", "user_2"] });
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, {
        results: {
          user_1: { permanentlyDeleted: true, deletedAt: "2026-12-15T00:00:00.000Z" },
          user_2: { permanentlyDeleted: false, deletedAt: null },
        },
      });
      assert.equal(mock.calls[0].method, "POST");
      assert.equal(mock.calls[0].url, `https://auth.example.com${prefix}/deleted-status`);
      assert.deepEqual(JSON.parse(mock.calls[0].body ?? "{}"), {
        targets: ["user_1", "user_2"],
      });
    });
  }
});
