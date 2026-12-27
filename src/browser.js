export const api = globalThis.browser || globalThis.chrome;
// These Firefox builds require versions with built-in data consent (140+).
export const hasFirefoxDataConsent = typeof api.runtime.getBrowserInfo === 'function';
export async function authenticationConsentGranted() {
  if (!hasFirefoxDataConsent) return true;
  const granted = await api.permissions.getAll();
  return granted.data_collection?.includes('authenticationInfo') ?? false;
}
export async function requireAuthenticationConsent() {
  if (!await authenticationConsentGranted()) {
    throw new Error('Allow authentication information in Settings to connect to your Kuma account. Public status pages do not require it.');
  }
}
