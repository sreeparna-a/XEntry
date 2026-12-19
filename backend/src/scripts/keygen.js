import nacl from "tweetnacl";
import naclUtil from "tweetnacl-util";

const { encodeBase64 } = naclUtil;
const keyPair = nacl.sign.keyPair();

console.log("# Add SIGNING_PRIVATE_KEY to backend/.env (keep secret!):");
console.log(`SIGNING_PRIVATE_KEY=${encodeBase64(keyPair.secretKey)}`);
console.log("");
console.log("# Public key (auto-derived by server and exposed at GET /api/roster):");
console.log(`# SIGNING_PUBLIC_KEY=${encodeBase64(keyPair.publicKey)}`);
