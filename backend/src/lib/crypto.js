import crypto from "node:crypto";
import nacl from "tweetnacl";
import naclUtil from "tweetnacl-util";

const { decodeBase64, encodeBase64, decodeUTF8, encodeUTF8 } = naclUtil;

export const SHORT_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const SHORT_CODE_LENGTH = 8;

let cachedKeyPair = null;

function getKeyPair() {
  if (cachedKeyPair) return cachedKeyPair;

  const rawPrivateKey = process.env.SIGNING_PRIVATE_KEY?.trim();
  if (!rawPrivateKey) {
    throw new Error(
      "SIGNING_PRIVATE_KEY is missing in environment. Run `npm run keygen` and add it to backend/.env."
    );
  }

  const keyBytes = decodeBase64(rawPrivateKey);
  if (keyBytes.length === nacl.sign.secretKeyLength) {
    cachedKeyPair = nacl.sign.keyPair.fromSecretKey(keyBytes);
  } else if (keyBytes.length === nacl.sign.seedLength) {
    cachedKeyPair = nacl.sign.keyPair.fromSeed(keyBytes);
  } else {
    throw new Error(
      `Invalid SIGNING_PRIVATE_KEY length (${keyBytes.length} bytes). Expected 64-byte Ed25519 secretKey or 32-byte seed.`
    );
  }

  return cachedKeyPair;
}

export function getPublicKeyBase64() {
  return encodeBase64(getKeyPair().publicKey);
}

export function toBase64Url(bytes) {
  return encodeBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function fromBase64Url(str) {
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return decodeBase64(normalized + pad);
}

/**
 * Compact signed pass token:
 * base64url(JSON {v:1, p:passId, s:studentId, w:workshopId}) + "." + base64url(Ed25519 signature of payload bytes)
 */
export function signPassToken({ passId, studentId, workshopId }) {
  const { secretKey } = getKeyPair();
  const payload = {
    v: 1,
    p: passId,
    s: studentId,
    w: workshopId,
  };
  const payloadBytes = decodeUTF8(JSON.stringify(payload));
  const signatureBytes = nacl.sign.detached(payloadBytes, secretKey);
  return `${toBase64Url(payloadBytes)}.${toBase64Url(signatureBytes)}`;
}

export function verifyPassToken(token) {
  try {
    if (typeof token !== "string" || !token.includes(".")) {
      return { valid: false, error: "Malformed QR token format" };
    }

    const parts = token.trim().split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { valid: false, error: "Malformed QR token segments" };
    }

    const payloadBytes = fromBase64Url(parts[0]);
    const signatureBytes = fromBase64Url(parts[1]);

    if (signatureBytes.length !== nacl.sign.signatureLength) {
      return { valid: false, error: "Invalid signature length" };
    }

    const { publicKey } = getKeyPair();
    const ok = nacl.sign.detached.verify(payloadBytes, signatureBytes, publicKey);
    if (!ok) {
      return { valid: false, error: "Invalid cryptographic signature (forged or tampered pass)" };
    }

    const payload = JSON.parse(encodeUTF8(payloadBytes));
    if (!payload || payload.v !== 1 || !payload.p || !payload.s || !payload.w) {
      return { valid: false, error: "Invalid pass payload structure" };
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
    return { valid: false, error: "Failed to parse or verify QR token" };
  }
}

export function generateShortCode() {
  const bytes = crypto.randomBytes(SHORT_CODE_LENGTH);
  let code = "";
  for (let i = 0; i < SHORT_CODE_LENGTH; i++) {
    code += SHORT_CODE_ALPHABET[bytes[i] % SHORT_CODE_ALPHABET.length];
  }
  return code;
}

export function normalizeShortCode(input) {
  if (typeof input !== "string") return "";
  return input.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function formatShortCode(code) {
  const clean = normalizeShortCode(code);
  if (clean.length <= 4) return clean;
  return `${clean.slice(0, 4)}-${clean.slice(4, 8)}`;
}
