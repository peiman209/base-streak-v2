
const encoder = new TextEncoder();

function toBase64Url(bytes) {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function fromBase64Url(value) {
  const base64 = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const binary = atob(
    base64 + "=".repeat((4 - base64.length % 4) % 4)
  );

  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function getSigningKey(secret) {
  if (!secret || secret.length < 64) {
    throw new Error("Invalid SESSION_SECRET");
  }

  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function createSession(env, walletAddress) {
  const now = Math.floor(Date.now() / 1000);

  const payload = {
    walletAddress: walletAddress.toLowerCase(),
    issuedAt: now,
    expiresAt: now + 7 * 24 * 60 * 60
  };

  const payloadEncoded = toBase64Url(
    encoder.encode(JSON.stringify(payload))
  );

  const key = await getSigningKey(env.SESSION_SECRET);

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payloadEncoded)
  );

  return payloadEncoded + "." + toBase64Url(
    new Uint8Array(signature)
  );
}

export async function verifySession(env, token) {
  try {
    if (typeof token !== "string") return null;

    const parts = token.split(".");

    if (parts.length !== 2) return null;

    const [payloadEncoded, signatureEncoded] = parts;

    const key = await getSigningKey(env.SESSION_SECRET);

    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(signatureEncoded),
      encoder.encode(payloadEncoded)
    );

    if (!valid) return null;

    const payload = JSON.parse(
      new TextDecoder().decode(
        fromBase64Url(payloadEncoded)
      )
    );

    const now = Math.floor(Date.now() / 1000);

    if (
      typeof payload.walletAddress !== "string" ||
      !/^0x[a-f0-9]{40}$/.test(payload.walletAddress) ||
      !Number.isInteger(payload.expiresAt) ||
      !Number.isInteger(payload.issuedAt) ||
      payload.expiresAt <= now ||
      payload.issuedAt > now ||
      payload.expiresAt - payload.issuedAt > 7 * 24 * 60 * 60
    ) {
      return null;
    }

    return payload.walletAddress;

  } catch (error) {
    return null;
  }
}
