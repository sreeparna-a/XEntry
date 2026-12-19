import nacl from "tweetnacl";
import { decodeBase64, encodeUTF8 } from "tweetnacl-util";

export function fromBase64Url(str) {
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad =
    normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return decodeBase64(normalized + pad);
}

/**
 * Verifies an Ed25519 signed QR pass token completely offline using the cached public key.
 * Token format: base64url(JSON {v:1, p:passId, s:studentId, w:workshopId}).base64url(signature)
 */
export function verifyPassTokenOffline(token, publicKeyBase64) {
  try {
    if (!publicKeyBase64) {
      return {
        valid: false,
        error: "No signing public key cached yet. Connect once to download roster.",
      };
    }

    if (typeof token !== "string" || !token.includes(".")) {
      return { valid: false, error: "Malformed QR token" };
    }

    const parts = token.trim().split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { valid: false, error: "Malformed QR token segments" };
    }

    const payloadBytes = fromBase64Url(parts[0]);
    const signatureBytes = fromBase64Url(parts[1]);
    const publicKeyBytes = decodeBase64(publicKeyBase64);

    if (signatureBytes.length !== nacl.sign.signatureLength) {
      return { valid: false, error: "Invalid QR signature length" };
    }

    const isValid = nacl.sign.detached.verify(
      payloadBytes,
      signatureBytes,
      publicKeyBytes
    );

    if (!isValid) {
      return {
        valid: false,
        error: "FORGED OR TAMPERED QR — Ed25519 signature verification failed",
      };
    }

    const payload = JSON.parse(encodeUTF8(payloadBytes));
    if (!payload || payload.v !== 1 || !payload.p || !payload.s || !payload.w) {
      return { valid: false, error: "Invalid QR payload structure" };
    }

    return {
      valid: true,
      payload: {
        version: payload.v,
        passId: payload.p,
        studentId: payload.s,
        workshopId: payload.w,
      },
    };
  } catch {
    return { valid: false, error: "Could not decode QR pass token" };
  }
}

export function normalizeShortCode(input) {
  if (typeof input !== "string") return "";
  return input.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function formatShortCode(input) {
  const clean = normalizeShortCode(input).slice(0, 8);
  if (clean.length <= 4) return clean;
  return `${clean.slice(0, 4)}-${clean.slice(4, 8)}`;
}
