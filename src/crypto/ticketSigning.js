// Signs and verifies visitor QR payloads with Ed25519 so a scanning device holding
// only the public key can authenticate a ticket with zero network access. This is
// what makes offline scanning safe from forged/edited QR codes; it does NOT by
// itself prevent replaying an already-redeemed ticket -- that still requires the
// device to track redemption state locally and reconcile with the server
// (see redemptionService.js).

const crypto = require('crypto');
const fs = require('fs');

let privateKey = null;
let publicKey = null;

function loadKeys() {
  if (privateKey && publicKey) return;
  const privPath = process.env.TICKET_SIGNING_PRIVATE_KEY_PATH || './keys/private.pem';
  const pubPath = process.env.TICKET_SIGNING_PUBLIC_KEY_PATH || './keys/public.pem';
  privateKey = fs.existsSync(privPath) ? crypto.createPrivateKey(fs.readFileSync(privPath)) : null;
  publicKey = crypto.createPublicKey(fs.readFileSync(pubPath));
}

function sign(payload) {
  loadKeys();
  if (!privateKey) throw new Error('Signing key not available on this process');
  const payloadBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const signature = crypto.sign(null, payloadBuf, privateKey);
  return `${payloadBuf.toString('base64url')}.${signature.toString('base64url')}`;
}

function verify(token) {
  loadKeys();
  const parts = typeof token === 'string' ? token.split('.') : null;
  if (!parts || parts.length !== 2) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }
  const [payloadPart, signaturePart] = parts;
  let payloadBuf;
  try {
    payloadBuf = Buffer.from(payloadPart, 'base64url');
  } catch {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }
  const signature = Buffer.from(signaturePart, 'base64url');
  const ok = crypto.verify(null, payloadBuf, publicKey, signature);
  if (!ok) return { valid: false, reason: 'BAD_SIGNATURE' };
  let payload;
  try {
    payload = JSON.parse(payloadBuf.toString('utf8'));
  } catch {
    return { valid: false, reason: 'MALFORMED_PAYLOAD' };
  }
  if (payload.exp && Date.now() / 1000 > payload.exp) {
    return { valid: false, reason: 'EXPIRED', payload };
  }
  return { valid: true, payload };
}

module.exports = { sign, verify };
