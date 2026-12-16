const requiredHttps = (value, name, approvedOrigin) => {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be a valid URL`); }
  if (url.protocol !== 'https:') throw new Error(`${name} must use HTTPS`);
  if (approvedOrigin && url.origin !== approvedOrigin) throw new Error(`${name} must use the approved APP_BASE_URL origin`);
  return url;
};

export function validateRuntimePolicy(env) {
  const app = requiredHttps(env.APP_BASE_URL, 'APP_BASE_URL');
  const approved = app.origin;
  requiredHttps(env.WSS_TICKET_URL, 'WSS_TICKET_URL', approved);
  requiredHttps(env.WSS_ORIGIN, 'WSS_ORIGIN', approved);
  requiredHttps(env.WSS_REFERER, 'WSS_REFERER', approved);
  requiredHttps(env.RELEASE_IDENTITY_URL, 'RELEASE_IDENTITY_URL', approved);
  const smoke = new URL(env.WSS_SMOKE_URL);
  if (env.DEPLOY_ENV === 'production' && smoke.protocol !== 'wss:') {
    throw new Error('production WSS_SMOKE_URL must use wss://');
  }
  if (!['ws:', 'wss:'].includes(smoke.protocol)) throw new Error('WSS_SMOKE_URL must use ws:// or wss://');
  return { approvedOrigin: approved };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try { validateRuntimePolicy(process.env); } catch (error) { console.error(error.message); process.exit(1); }
}
