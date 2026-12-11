import type {
  PasskeyAuthenticationCredentialJSON,
  PasskeyAuthenticationOptionsJSON,
  PasskeyCredentialDescriptorJSON,
  PasskeyMediationRequirement,
  PasskeyRegistrationCredentialJSON,
  PasskeyRegistrationOptionsJSON,
} from "./types.js";

/**
 * Check whether browser WebAuthn APIs (`navigator.credentials` and `PublicKeyCredential`)
 * are available in the current runtime.
 */
export function isPasskeySupported(): boolean {
  return (
    typeof globalThis.navigator !== "undefined" &&
    Boolean(globalThis.navigator.credentials) &&
    typeof globalThis.PublicKeyCredential !== "undefined"
  );
}

function assertWebAuthnSupported(): void {
  if (!isPasskeySupported()) {
    throw new Error(
      "WebAuthn is not supported in this environment. Passkey registration and login require a secure browser context (HTTPS or localhost) with navigator.credentials and PublicKeyCredential."
    );
  }
}

/**
 * Decode a base64url string into an `ArrayBuffer`.
 */
export function base64urlToBuffer(base64url: string): ArrayBuffer {
  const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (base64.length % 4)) % 4;
  const padded = base64 + "=".repeat(padLength);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Encode an `ArrayBuffer` or `ArrayBufferView` into an unpadded base64url string.
 */
export function bufferToBase64url(buffer: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  // Chunk conversion avoids call-stack limits on large buffers
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCredentialDescriptors(
  descriptors?: PasskeyCredentialDescriptorJSON[]
): PublicKeyCredentialDescriptor[] | undefined {
  if (!descriptors) return undefined;
  return descriptors.map((desc) => ({
    ...desc,
    id: base64urlToBuffer(desc.id),
    transports: desc.transports as AuthenticatorTransport[] | undefined,
  }));
}

function getClientExtensionResultsSafe(
  credential: PublicKeyCredential
): Record<string, unknown> {
  if (typeof credential.getClientExtensionResults === "function") {
    return credential.getClientExtensionResults() as Record<string, unknown>;
  }
  return {};
}

function getAuthenticatorAttachmentSafe(credential: PublicKeyCredential): string | undefined {
  const attachment = (credential as PublicKeyCredential & { authenticatorAttachment?: string | null })
    .authenticatorAttachment;
  return typeof attachment === "string" ? attachment : undefined;
}

export interface StartPasskeyRegistrationOptions {
  /** Optional AbortSignal to cancel the browser WebAuthn prompt */
  signal?: AbortSignal;
}

export interface StartPasskeyAuthenticationOptions {
  /** Browser credential mediation mode (e.g. "conditional" for passkey autofill) */
  mediation?: PasskeyMediationRequirement;
  /** Optional AbortSignal to cancel the browser WebAuthn prompt */
  signal?: AbortSignal;
}

/**
 * Execute the browser WebAuthn credential creation ceremony (`navigator.credentials.create`)
 * using the JSON options returned by `liquid.users.getPasskeyRegistrationOptions()`.
 *
 * Returns a JSON-serializable credential object ready to pass to `liquid.users.verifyPasskeyRegistration()`.
 *
 * **WebAuthn domain / `rpId` behavior:**
 * - Direct browser registration from your app only works when Liquid and your client app share a root
 *   domain (with `PASSKEY_RP_ID` set to the parent domain and `PASSKEY_ORIGINS` / `CORS_ALLOWED_ORIGINS`
 *   configured on the Liquid server).
 * - Apps hosted on a separate root domain cannot create passkeys for Liquid's `rpId` directly and must
 *   enroll users on Liquid's hosted `/register-passkey` page instead (see `liquid.users.buildRegisterPasskeyUrl()`).
 */
export async function startPasskeyRegistration(
  options: PasskeyRegistrationOptionsJSON,
  helperOptions?: StartPasskeyRegistrationOptions
): Promise<PasskeyRegistrationCredentialJSON> {
  assertWebAuthnSupported();

  const publicKey: PublicKeyCredentialCreationOptions = {
    ...(options as unknown as PublicKeyCredentialCreationOptions),
    challenge: base64urlToBuffer(options.challenge),
    user: {
      ...options.user,
      id: base64urlToBuffer(options.user.id),
    },
    excludeCredentials: decodeCredentialDescriptors(options.excludeCredentials),
  };

  const credential = (await navigator.credentials.create({
    publicKey,
    signal: helperOptions?.signal,
  })) as PublicKeyCredential | null;

  if (!credential) {
    throw new Error("Passkey registration was cancelled or returned no credential.");
  }

  const response = credential.response as AuthenticatorAttestationResponse & {
    getTransports?: () => string[];
    getPublicKeyAlgorithm?: () => number;
    getPublicKey?: () => ArrayBuffer | null;
    getAuthenticatorData?: () => ArrayBuffer;
  };

  const serializedResponse: PasskeyRegistrationCredentialJSON["response"] = {
    clientDataJSON: bufferToBase64url(response.clientDataJSON),
    attestationObject: bufferToBase64url(response.attestationObject),
  };

  if (typeof response.getTransports === "function") {
    serializedResponse.transports = response.getTransports();
  }
  if (typeof response.getPublicKeyAlgorithm === "function") {
    serializedResponse.publicKeyAlgorithm = response.getPublicKeyAlgorithm();
  }
  if (typeof response.getPublicKey === "function") {
    const publicKeyBuffer = response.getPublicKey();
    if (publicKeyBuffer) {
      serializedResponse.publicKey = bufferToBase64url(publicKeyBuffer);
    }
  }
  if (typeof response.getAuthenticatorData === "function") {
    const authData = response.getAuthenticatorData();
    if (authData) {
      serializedResponse.authenticatorData = bufferToBase64url(authData);
    }
  }

  const authenticatorAttachment = getAuthenticatorAttachmentSafe(credential);

  return {
    id: credential.id,
    rawId: bufferToBase64url(credential.rawId),
    type: credential.type || "public-key",
    response: serializedResponse,
    ...(authenticatorAttachment !== undefined ? { authenticatorAttachment } : {}),
    clientExtensionResults: getClientExtensionResultsSafe(credential),
  };
}

/**
 * Execute the browser WebAuthn credential assertion ceremony (`navigator.credentials.get`)
 * using the JSON options returned by `liquid.users.getPasskeyLoginOptions()`.
 *
 * Returns a JSON-serializable assertion credential ready to pass to `liquid.users.verifyPasskeyLogin()`.
 *
 * **WebAuthn domain / `rpId` behavior:**
 * - Direct browser passkey login from your app only works when Liquid and your client app share a root
 *   domain (with `PASSKEY_RP_ID` set to the parent domain and `PASSKEY_ORIGINS` / `CORS_ALLOWED_ORIGINS`
 *   configured on the Liquid server).
 * - Apps hosted on a separate root domain must authenticate users on Liquid's hosted `/login` page instead
 *   (see `liquid.users.buildPasskeyLoginUrl()`).
 */
export async function startPasskeyAuthentication(
  options: PasskeyAuthenticationOptionsJSON,
  helperOptions?: StartPasskeyAuthenticationOptions
): Promise<PasskeyAuthenticationCredentialJSON> {
  assertWebAuthnSupported();

  const publicKey: PublicKeyCredentialRequestOptions = {
    ...(options as unknown as PublicKeyCredentialRequestOptions),
    challenge: base64urlToBuffer(options.challenge),
    allowCredentials: decodeCredentialDescriptors(options.allowCredentials),
  };

  const credential = (await navigator.credentials.get({
    publicKey,
    mediation: helperOptions?.mediation,
    signal: helperOptions?.signal,
  })) as PublicKeyCredential | null;

  if (!credential) {
    throw new Error("Passkey authentication was cancelled or returned no credential.");
  }

  const response = credential.response as AuthenticatorAssertionResponse;
  const authenticatorAttachment = getAuthenticatorAttachmentSafe(credential);

  return {
    id: credential.id,
    rawId: bufferToBase64url(credential.rawId),
    type: credential.type || "public-key",
    response: {
      clientDataJSON: bufferToBase64url(response.clientDataJSON),
      authenticatorData: bufferToBase64url(response.authenticatorData),
      signature: bufferToBase64url(response.signature),
      ...(response.userHandle ? { userHandle: bufferToBase64url(response.userHandle) } : {}),
    },
    ...(authenticatorAttachment !== undefined ? { authenticatorAttachment } : {}),
    clientExtensionResults: getClientExtensionResultsSafe(credential),
  };
}
