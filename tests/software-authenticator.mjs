// A minimal authenticator for tests: real ES256 keys and real WebAuthn byte formats, "none" attestation.
import crypto from 'node:crypto';

const sha = data => crypto.createHash('sha256').update(data).digest();
const head = (major, n) => n < 24 ? Buffer.from([major << 5 | n]) : n < 256 ? Buffer.from([major << 5 | 24, n]) : Buffer.from([major << 5 | 25, n >> 8, n & 255]);
const cbor = value => {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
};
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

export function createAuthenticator() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const rawId = crypto.randomBytes(32), id = rawId.toString('base64url');
  let counter = 0, userHandle = '';
  const authData = (rpID, flags, extra = Buffer.alloc(0)) => Buffer.concat([sha(rpID), Buffer.from([flags]), u32(counter), extra]);
  return {
    id,
    register(options, origin, { flags = 0x45 } = {}) {
      userHandle = options.user.id;
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
      const attested = Buffer.concat([Buffer.alloc(16), Buffer.from([0, rawId.length]), rawId, cose]);
      const attestationObject = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData(options.rp.id, flags, attested)]]));
      return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: {
        clientDataJSON: clientData('webauthn.create', options.challenge, origin).toString('base64url'),
        attestationObject: attestationObject.toString('base64url'), transports: ['internal'] } };
    },
    authenticate(options, origin, { flags = 0x05, tamper = false } = {}) {
      counter += 1;
      const data = authData(options.rpId, flags), client = clientData('webauthn.get', options.challenge, origin);
      const signature = crypto.sign('sha256', Buffer.concat([data, sha(client)]), privateKey);
      if (tamper) signature[signature.length - 1] ^= 1;
      return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: {
        clientDataJSON: client.toString('base64url'), authenticatorData: data.toString('base64url'),
        signature: signature.toString('base64url'), userHandle } };
    }
  };
}
