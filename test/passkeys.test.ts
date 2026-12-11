import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  createLiquidClient,
  isPasskeySupported,
  startPasskeyRegistration,
  startPasskeyAuthentication,
  base64urlToBuffer,
  bufferToBase64url,
} from "../src/index.js";

interface RecordedFetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function mockFetchSequence(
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

function makeSamplePasskey(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    _id: "pk_123",
    name: "MacBook Touch ID",
    deviceType: "multiDevice" as const,
    backedUp: true,
    transports: ["internal", "hybrid"],
    lastUsedAt: "2026-12-01T10:00:00.000Z",
    createdAt: "2026-11-01T10:00:00.000Z",
    ...overrides,
  };
}

function installMockWebAuthn(handlers: {
  create?: (options?: CredentialCreationOptions) => Promise<Credential | null>;
  get?: (options?: CredentialRequestOptions) => Promise<Credential | null>;
}): () => void {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const originalPublicKeyCredential = Object.getOwnPropertyDescriptor(
    globalThis,
    "PublicKeyCredential"
  );

  Object.defineProperty(globalThis, "PublicKeyCredential", {
    configurable: true,
    writable: true,
    value: function MockPublicKeyCredential() {},
  });

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: {
      credentials: {
        create: handlers.create ?? (async () => null),
        get: handlers.get ?? (async () => null),
      },
    },
  });

  return () => {
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, "navigator");
    }

    if (originalPublicKeyCredential) {
      Object.defineProperty(globalThis, "PublicKeyCredential", originalPublicKeyCredential);
    } else {
      Reflect.deleteProperty(globalThis, "PublicKeyCredential");
    }
  };
}

describe("Base64URL helpers", () => {
  it("round-trips binary buffers and Uint8Array views with byteOffset", () => {
    const raw = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const encoded = bufferToBase64url(raw);
    assert.equal(encoded.includes("+"), false);
    assert.equal(encoded.includes("/"), false);
    assert.equal(encoded.includes("="), false);

    const decoded = new Uint8Array(base64urlToBuffer(encoded));
    assert.deepEqual(Array.from(decoded), Array.from(raw));

    // Subarray with non-zero byteOffset and shorter byteLength
    const slice = raw.subarray(2, 6);
    const sliceEncoded = bufferToBase64url(slice);
    const sliceDecoded = new Uint8Array(base64urlToBuffer(sliceEncoded));
    assert.deepEqual(Array.from(sliceDecoded), [2, 250, 251, 252]);

    // Empty buffer
    assert.equal(bufferToBase64url(new ArrayBuffer(0)), "");
    assert.equal(base64urlToBuffer("").byteLength, 0);
  });
});

describe("Delegated / User Passkey APIs", () => {
  let restoreFetch: (() => void) | undefined;

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
  });

  it("lists passkeys via GET /user/passkeys", async () => {
    const passkey = makeSamplePasskey();
    const mock = mockFetchSequence([
      { status: 200, body: { ok: 1, data: { passkeys: [passkey] } } },
    ]);
    restoreFetch = mock.restore;

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "user_token",
    });

    const res = await liquid.users.listPasskeys();
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.passkeys, [passkey]);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].method, "GET");
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/passkeys");
    assert.equal(mock.calls[0].headers["authorization"], "Bearer user_token");
  });

  it("fetches registration options via POST /user/passkeys/register/options", async () => {
    const payload = {
      challengeId: "chal_reg_1",
      options: {
        rp: { name: "Liquid", id: "example.com" },
        user: { id: "dXNlcl8x", name: "alice", displayName: "Alice" },
        challenge: "Y2hhbGxlbmdl",
        pubKeyCredParams: [{ alg: -7, type: "public-key" as const }],
      },
    };
    const mock = mockFetchSequence([{ status: 200, body: { ok: 1, data: payload } }]);
    restoreFetch = mock.restore;

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "user_token",
    });

    const res = await liquid.users.getPasskeyRegistrationOptions();
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, payload);
    assert.equal(mock.calls[0].method, "POST");
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/passkeys/register/options");
    assert.equal(mock.calls[0].headers["authorization"], "Bearer user_token");
  });

  it("verifies passkey registration via POST /user/passkeys/register/verify", async () => {
    const passkey = makeSamplePasskey({ name: "Office Key" });
    const mock = mockFetchSequence([{ status: 200, body: { ok: 1, data: { passkey } } }]);
    restoreFetch = mock.restore;

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "user_token",
    });

    const credential = {
      id: "cred_1",
      rawId: "Y3JlZF8x",
      type: "public-key" as const,
      response: {
        clientDataJSON: "Y2xpZW50",
        attestationObject: "YXR0ZXN0",
        transports: ["usb"],
      },
      clientExtensionResults: {},
    };

    const res = await liquid.users.verifyPasskeyRegistration({
      challengeId: "chal_reg_1",
      credential,
      name: "Office Key",
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.data.passkey, passkey);
    assert.equal(mock.calls[0].method, "POST");
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/passkeys/register/verify");
    assert.deepEqual(JSON.parse(mock.calls[0].body!), {
      challengeId: "chal_reg_1",
      credential,
      name: "Office Key",
    });
  });

  it("renames a passkey via PATCH /user/passkeys/:passkeyId with only { name } in body", async () => {
    const renamed = makeSamplePasskey({ _id: "pk/123", name: "Renamed Key" });
    const mock = mockFetchSequence([{ status: 200, body: { ok: 1, data: { passkey: renamed } } }]);
    restoreFetch = mock.restore;

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "user_token",
    });

    const res = await liquid.users.renamePasskey({
      passkeyId: "pk/123",
      name: "Renamed Key",
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.data.passkey, renamed);
    assert.equal(mock.calls[0].method, "PATCH");
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/passkeys/pk%2F123");
    assert.deepEqual(JSON.parse(mock.calls[0].body!), { name: "Renamed Key" });
  });

  it("deletes a passkey via DELETE /user/passkeys/:passkeyId", async () => {
    const mock = mockFetchSequence([{ status: 200, body: { ok: 1, data: { deleted: true } } }]);
    restoreFetch = mock.restore;

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "user_token",
    });

    const res = await liquid.users.deletePasskey({ passkeyId: "pk_123" });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, { deleted: true });
    assert.equal(mock.calls[0].method, "DELETE");
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/passkeys/pk_123");
    assert.equal(mock.calls[0].headers["authorization"], "Bearer user_token");
  });

  it("fetches login options publicly via POST /user/passkeys/login/options", async () => {
    const payload = {
      challengeId: "chal_login_1",
      options: {
        challenge: "bG9naW4tY2hhbA",
        rpId: "example.com",
        allowCredentials: [{ id: "Y3JlZF8x", type: "public-key" as const, transports: ["internal"] }],
      },
    };
    const mock = mockFetchSequence([
      { status: 200, body: { ok: 1, data: payload } },
      { status: 200, body: { ok: 1, data: payload } },
    ]);
    restoreFetch = mock.restore;

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "should_not_be_sent",
    });

    const res1 = await liquid.users.getPasskeyLoginOptions();
    assert.equal(res1.ok, true);
    assert.equal(mock.calls[0].method, "POST");
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/passkeys/login/options");
    assert.equal(mock.calls[0].headers["authorization"], undefined);
    assert.deepEqual(JSON.parse(mock.calls[0].body!), {});

    const res2 = await liquid.users.getPasskeyLoginOptions({ username: "alice" });
    assert.equal(res2.ok, true);
    assert.equal(mock.calls[1].headers["authorization"], undefined);
    assert.deepEqual(JSON.parse(mock.calls[1].body!), { username: "alice" });
  });

  it("verifies passkey login publicly via POST /user/passkeys/login/verify", async () => {
    const loginResult = {
      "2faEnabled": false,
      hasPasskey: true,
      userInfo: { _id: "u_1", username: "alice" },
    };
    const mock = mockFetchSequence([{ status: 200, body: { ok: 1, data: loginResult } }]);
    restoreFetch = mock.restore;

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "should_not_be_sent",
    });

    const credential = {
      id: "cred_1",
      rawId: "Y3JlZF8x",
      type: "public-key" as const,
      response: {
        clientDataJSON: "Y2xpZW50",
        authenticatorData: "YXV0aA",
        signature: "c2ln",
        userHandle: "dXNlcl8x",
      },
      clientExtensionResults: {},
    };

    const res = await liquid.users.verifyPasskeyLogin({
      challengeId: "chal_login_1",
      credential,
      userAgent: "MyBrowser/1.0",
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.data, loginResult);
    assert.equal(mock.calls[0].method, "POST");
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/passkeys/login/verify");
    assert.equal(mock.calls[0].headers["authorization"], undefined);
    assert.deepEqual(JSON.parse(mock.calls[0].body!), {
      challengeId: "chal_login_1",
      credential,
      userAgent: "MyBrowser/1.0",
    });
  });

  it("builds hosted passkey registration and login URLs", () => {
    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com/",
      getAccessToken: () => "",
    });

    assert.equal(
      liquid.users.buildRegisterPasskeyUrl(),
      "https://auth.example.com/register-passkey"
    );
    assert.equal(liquid.users.buildPasskeyLoginUrl(), "https://auth.example.com/login");
  });
});

describe("Admin Passkey APIs", () => {
  let restoreFetch: (() => void) | undefined;

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
  });

  it("lists passkeys for a target user via GET /user/admin-api/passkeys?target=<userId>", async () => {
    const passkey = makeSamplePasskey();
    const mock = mockFetchSequence([
      { status: 200, body: { ok: 1, data: { passkeys: [passkey] } } },
    ]);
    restoreFetch = mock.restore;

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "admin_token",
    });

    const res = await liquid.admin.users.listPasskeys({ target: "user_42" });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.passkeys, [passkey]);
    assert.equal(mock.calls[0].method, "GET");
    assert.equal(
      mock.calls[0].url,
      "https://auth.example.com/user/admin-api/passkeys?target=user_42"
    );
    assert.equal(mock.calls[0].headers["authorization"], "Bearer admin_token");
  });

  it("deletes a passkey as admin via DELETE /user/admin-api/passkeys/:passkeyId", async () => {
    const mock = mockFetchSequence([{ status: 200, body: { ok: 1, data: { deleted: true } } }]);
    restoreFetch = mock.restore;

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "admin_token",
    });

    const res = await liquid.admin.users.deletePasskey({ passkeyId: "pk_99" });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, { deleted: true });
    assert.equal(mock.calls[0].method, "DELETE");
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/admin-api/passkeys/pk_99");
    assert.equal(mock.calls[0].headers["authorization"], "Bearer admin_token");
  });
});

describe("Browser WebAuthn Passkey Helpers", () => {
  let restoreWebAuthn: (() => void) | undefined;
  let restoreFetch: (() => void) | undefined;

  beforeEach(() => {
    restoreWebAuthn = undefined;
    restoreFetch = undefined;
  });

  afterEach(() => {
    restoreWebAuthn?.();
    restoreFetch?.();
  });

  it("detects WebAuthn support accurately and throws if unavailable", async () => {
    assert.equal(isPasskeySupported(), false);

    await assert.rejects(
      () =>
        startPasskeyRegistration({
          rp: { name: "Liquid" },
          user: { id: "dXNlcg", name: "alice", displayName: "Alice" },
          challenge: "Y2hhbA",
          pubKeyCredParams: [{ alg: -7, type: "public-key" }],
        }),
      /WebAuthn is not supported/
    );

    restoreWebAuthn = installMockWebAuthn({});
    assert.equal(isPasskeySupported(), true);
  });

  it("startPasskeyRegistration converts buffers, calls navigator.credentials.create, and serializes output", async () => {
    const rawIdBytes = new Uint8Array([10, 20, 30, 40]);
    const clientDataBytes = new Uint8Array([1, 2, 3]);
    const attestationBytes = new Uint8Array([4, 5, 6]);
    const pubKeyBytes = new Uint8Array([7, 8, 9]);
    const authDataBytes = new Uint8Array([11, 12, 13]);

    let receivedCreateOptions: CredentialCreationOptions | undefined;

    restoreWebAuthn = installMockWebAuthn({
      create: async (opts) => {
        receivedCreateOptions = opts;
        return {
          id: bufferToBase64url(rawIdBytes),
          rawId: rawIdBytes.buffer,
          type: "public-key",
          authenticatorAttachment: "platform",
          getClientExtensionResults: () => ({ credProps: { rk: true } }),
          response: {
            clientDataJSON: clientDataBytes.buffer,
            attestationObject: attestationBytes.buffer,
            getTransports: () => ["internal", "hybrid"],
            getPublicKeyAlgorithm: () => -7,
            getPublicKey: () => pubKeyBytes.buffer,
            getAuthenticatorData: () => authDataBytes.buffer,
          },
        } as unknown as Credential;
      },
    });

    const controller = new AbortController();
    const challengeBytes = new Uint8Array([99, 100, 101]);
    const userIdBytes = new Uint8Array([50, 51]);
    const excludeIdBytes = new Uint8Array([70, 71]);

    const result = await startPasskeyRegistration(
      {
        rp: { name: "Liquid", id: "example.com" },
        user: {
          id: bufferToBase64url(userIdBytes),
          name: "alice",
          displayName: "Alice",
        },
        challenge: bufferToBase64url(challengeBytes),
        pubKeyCredParams: [{ alg: -7, type: "public-key" }],
        excludeCredentials: [
          { id: bufferToBase64url(excludeIdBytes), type: "public-key", transports: ["usb"] },
        ],
      },
      { signal: controller.signal }
    );

    assert.ok(receivedCreateOptions?.publicKey);
    assert.equal(receivedCreateOptions.signal, controller.signal);
    assert.deepEqual(
      Array.from(new Uint8Array(receivedCreateOptions.publicKey.challenge as ArrayBuffer)),
      [99, 100, 101]
    );
    assert.deepEqual(
      Array.from(new Uint8Array(receivedCreateOptions.publicKey.user.id as ArrayBuffer)),
      [50, 51]
    );
    assert.deepEqual(
      Array.from(
        new Uint8Array(receivedCreateOptions.publicKey.excludeCredentials![0].id as ArrayBuffer)
      ),
      [70, 71]
    );

    assert.equal(result.id, bufferToBase64url(rawIdBytes));
    assert.equal(result.rawId, bufferToBase64url(rawIdBytes));
    assert.equal(result.type, "public-key");
    assert.equal(result.authenticatorAttachment, "platform");
    assert.deepEqual(result.clientExtensionResults, { credProps: { rk: true } });
    assert.deepEqual(result.response, {
      clientDataJSON: bufferToBase64url(clientDataBytes),
      attestationObject: bufferToBase64url(attestationBytes),
      transports: ["internal", "hybrid"],
      publicKeyAlgorithm: -7,
      publicKey: bufferToBase64url(pubKeyBytes),
      authenticatorData: bufferToBase64url(authDataBytes),
    });
  });

  it("startPasskeyRegistration throws if navigator.credentials.create returns null", async () => {
    restoreWebAuthn = installMockWebAuthn({ create: async () => null });

    await assert.rejects(
      () =>
        startPasskeyRegistration({
          rp: { name: "Liquid" },
          user: { id: "dXNlcg", name: "alice", displayName: "Alice" },
          challenge: "Y2hhbA",
          pubKeyCredParams: [{ alg: -7, type: "public-key" }],
        }),
      /cancelled or returned no credential/
    );
  });

  it("startPasskeyAuthentication converts buffers, forwards mediation/signal, and serializes output", async () => {
    const rawIdBytes = new Uint8Array([1, 2, 3, 4]);
    const clientDataBytes = new Uint8Array([5, 6]);
    const authDataBytes = new Uint8Array([7, 8]);
    const signatureBytes = new Uint8Array([9, 10]);
    const userHandleBytes = new Uint8Array([11, 12]);

    let receivedGetOptions: CredentialRequestOptions | undefined;

    restoreWebAuthn = installMockWebAuthn({
      get: async (opts) => {
        receivedGetOptions = opts;
        return {
          id: bufferToBase64url(rawIdBytes),
          rawId: rawIdBytes.buffer,
          type: "public-key",
          getClientExtensionResults: () => ({}),
          response: {
            clientDataJSON: clientDataBytes.buffer,
            authenticatorData: authDataBytes.buffer,
            signature: signatureBytes.buffer,
            userHandle: userHandleBytes.buffer,
          },
        } as unknown as Credential;
      },
    });

    const controller = new AbortController();
    const challengeBytes = new Uint8Array([21, 22]);
    const allowIdBytes = new Uint8Array([31, 32]);

    const result = await startPasskeyAuthentication(
      {
        challenge: bufferToBase64url(challengeBytes),
        rpId: "example.com",
        allowCredentials: [{ id: bufferToBase64url(allowIdBytes), type: "public-key" }],
      },
      { mediation: "conditional", signal: controller.signal }
    );

    assert.ok(receivedGetOptions?.publicKey);
    assert.equal(receivedGetOptions.mediation, "conditional");
    assert.equal(receivedGetOptions.signal, controller.signal);
    assert.deepEqual(
      Array.from(new Uint8Array(receivedGetOptions.publicKey.challenge as ArrayBuffer)),
      [21, 22]
    );
    assert.deepEqual(
      Array.from(
        new Uint8Array(receivedGetOptions.publicKey.allowCredentials![0].id as ArrayBuffer)
      ),
      [31, 32]
    );

    assert.deepEqual(result, {
      id: bufferToBase64url(rawIdBytes),
      rawId: bufferToBase64url(rawIdBytes),
      type: "public-key",
      response: {
        clientDataJSON: bufferToBase64url(clientDataBytes),
        authenticatorData: bufferToBase64url(authDataBytes),
        signature: bufferToBase64url(signatureBytes),
        userHandle: bufferToBase64url(userHandleBytes),
      },
      clientExtensionResults: {},
    });
  });

  it("liquid.users.registerPasskey orchestrates options -> WebAuthn create -> verify", async () => {
    const passkey = makeSamplePasskey({ name: "Laptop" });
    const mock = mockFetchSequence([
      {
        status: 200,
        body: {
          ok: 1,
          data: {
            challengeId: "chal_reg_99",
            options: {
              rp: { name: "Liquid", id: "example.com" },
              user: { id: "dXNlcl85OQ", name: "alice", displayName: "Alice" },
              challenge: "Y2hhbGxlbmdl",
              pubKeyCredParams: [{ alg: -7, type: "public-key" }],
            },
          },
        },
      },
      {
        status: 200,
        body: { ok: 1, data: { passkey } },
      },
    ]);
    restoreFetch = mock.restore;

    restoreWebAuthn = installMockWebAuthn({
      create: async () =>
        ({
          id: "Y3JlZF85OQ",
          rawId: new Uint8Array([1, 2]).buffer,
          type: "public-key",
          getClientExtensionResults: () => ({}),
          response: {
            clientDataJSON: new Uint8Array([3, 4]).buffer,
            attestationObject: new Uint8Array([5, 6]).buffer,
            getTransports: () => ["internal"],
          },
        }) as unknown as Credential,
    });

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "user_token",
    });

    const res = await liquid.users.registerPasskey({ name: "Laptop" });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.passkey, passkey);
    assert.equal(mock.calls.length, 2);
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/passkeys/register/options");
    assert.equal(mock.calls[1].url, "https://auth.example.com/user/passkeys/register/verify");

    const verifyBody = JSON.parse(mock.calls[1].body!);
    assert.equal(verifyBody.challengeId, "chal_reg_99");
    assert.equal(verifyBody.name, "Laptop");
    assert.equal(verifyBody.credential.id, "Y3JlZF85OQ");
  });

  it("liquid.users.registerPasskey returns early without calling WebAuthn if options fails", async () => {
    let webAuthnCalled = false;
    const mock = mockFetchSequence([
      { status: 401, ok: false, body: { ok: 0, error: "Unauthorized" } },
    ]);
    restoreFetch = mock.restore;
    restoreWebAuthn = installMockWebAuthn({
      create: async () => {
        webAuthnCalled = true;
        return null;
      },
    });

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "bad_token",
    });

    const res = await liquid.users.registerPasskey();
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
    assert.equal(webAuthnCalled, false);
    assert.equal(mock.calls.length, 1);
  });

  it("liquid.users.loginWithPasskey orchestrates login options -> WebAuthn get -> login verify", async () => {
    const loginVerifyData = {
      "2faEnabled": false,
      hasPasskey: true,
      userInfo: { _id: "u_1", username: "alice" },
    };
    const mock = mockFetchSequence([
      {
        status: 200,
        body: {
          ok: 1,
          data: {
            challengeId: "chal_login_77",
            options: {
              challenge: "Y2hhbGxlbmdl",
              rpId: "example.com",
            },
          },
        },
      },
      {
        status: 200,
        body: { ok: 1, data: loginVerifyData },
      },
    ]);
    restoreFetch = mock.restore;

    restoreWebAuthn = installMockWebAuthn({
      get: async () =>
        ({
          id: "Y3JlZF8x",
          rawId: new Uint8Array([1, 2]).buffer,
          type: "public-key",
          getClientExtensionResults: () => ({}),
          response: {
            clientDataJSON: new Uint8Array([3, 4]).buffer,
            authenticatorData: new Uint8Array([5, 6]).buffer,
            signature: new Uint8Array([7, 8]).buffer,
            userHandle: null,
          },
        }) as unknown as Credential,
    });

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "",
    });

    const res = await liquid.users.loginWithPasskey({
      email: "alice@example.com",
      userAgent: "TestAgent",
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.data, loginVerifyData);
    assert.equal(mock.calls.length, 2);
    assert.equal(mock.calls[0].url, "https://auth.example.com/user/passkeys/login/options");
    assert.equal(mock.calls[0].headers["authorization"], undefined);
    assert.deepEqual(JSON.parse(mock.calls[0].body!), { email: "alice@example.com" });

    assert.equal(mock.calls[1].url, "https://auth.example.com/user/passkeys/login/verify");
    assert.equal(mock.calls[1].headers["authorization"], undefined);
    const verifyBody = JSON.parse(mock.calls[1].body!);
    assert.equal(verifyBody.challengeId, "chal_login_77");
    assert.equal(verifyBody.userAgent, "TestAgent");
    assert.equal(verifyBody.credential.id, "Y3JlZF8x");
    assert.equal("userHandle" in verifyBody.credential.response, false);
  });

  it("liquid.users.loginWithPasskey returns early if login options fails", async () => {
    let webAuthnCalled = false;
    const mock = mockFetchSequence([
      { status: 404, ok: false, body: { ok: 0, error: "User not found" } },
    ]);
    restoreFetch = mock.restore;
    restoreWebAuthn = installMockWebAuthn({
      get: async () => {
        webAuthnCalled = true;
        return null;
      },
    });

    const liquid = createLiquidClient({
      baseUrl: "https://auth.example.com",
      getAccessToken: () => "",
    });

    const res = await liquid.users.loginWithPasskey({ username: "nobody" });
    assert.equal(res.ok, false);
    assert.equal(res.status, 404);
    assert.equal(webAuthnCalled, false);
    assert.equal(mock.calls.length, 1);
  });
});
