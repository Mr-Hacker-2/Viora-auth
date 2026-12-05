// Fakes only Google's two endpoints; everything else (the test bucket) uses the real fetch.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.href || input.url);
  if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'test' });
  if (url.hostname === 'openidconnect.googleapis.com') return Response.json({ email: process.env.MOCK_USER_EMAIL, email_verified: true, name: 'Victim', picture: '' });
  return realFetch(input, init);
};
