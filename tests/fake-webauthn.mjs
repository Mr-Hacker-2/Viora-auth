// Stand-in for @simplewebauthn/server so the routes can be tested where it is not installed.
// It checks challenge and origin ONLY. It verifies no signatures and proves nothing about cryptography.
import crypto from 'node:crypto';
const random = () => crypto.randomBytes(32).toString('base64url');
const client = r => JSON.parse(Buffer.from(r.response.clientDataJSON, 'base64url'));
const matches = (o) => client(o.response).challenge === o.expectedChallenge && client(o.response).origin === o.expectedOrigin;
export const generateRegistrationOptions = async o => ({ challenge: random(), rp: { id: o.rpID, name: o.rpName }, user: { id: Buffer.from(o.userID).toString('base64url'), name: o.userName, displayName: o.userDisplayName }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], excludeCredentials: o.excludeCredentials.map(c => ({ ...c, type: 'public-key' })), authenticatorSelection: o.authenticatorSelection, attestation: o.attestationType });
export const generateAuthenticationOptions = async o => ({ challenge: random(), rpId: o.rpID, userVerification: o.userVerification });
export const verifyRegistrationResponse = async o => ({ verified: matches(o), registrationInfo: { credential: { id: o.response.id, publicKey: new Uint8Array([1]), counter: 0, transports: o.response.response.transports }, credentialBackedUp: false } });
export const verifyAuthenticationResponse = async o => ({ verified: matches(o), authenticationInfo: { newCounter: o.credential.counter + 1, credentialBackedUp: false } });
