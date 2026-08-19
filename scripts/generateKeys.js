// Generates the Ed25519 keypair used to sign visitor QR tokens.
// Run once: `npm run generate-keys`.
// - keys/private.pem stays on the server only (used at ticket-issuance time).
// - keys/public.pem is provisioned onto every scanning device so it can verify
//   ticket authenticity completely offline.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const keysDir = path.join(__dirname, '..', 'keys');
fs.mkdirSync(keysDir, { recursive: true });

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

fs.writeFileSync(path.join(keysDir, 'private.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
fs.writeFileSync(path.join(keysDir, 'public.pem'), publicKey.export({ type: 'spki', format: 'pem' }));

console.log(`Keys written to ${keysDir}`);
console.log('Copy keys/public.pem to every scanning device. Keep keys/private.pem server-side only.');
