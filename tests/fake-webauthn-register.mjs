// Used with `node --import`: resolves @simplewebauthn/server to the stand-in above.
import { register } from 'node:module';
const hook = `export async function resolve(specifier, context, next) {
  if (specifier === '@simplewebauthn/server') return { url: ${JSON.stringify(new URL('./fake-webauthn.mjs', import.meta.url).href)}, shortCircuit: true };
  return next(specifier, context);
}`;
register('data:text/javascript,' + encodeURIComponent(hook));
