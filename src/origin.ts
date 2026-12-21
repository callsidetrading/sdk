export function serviceOrigin(url: string) {
  if (!/^https?:\/\/[^\s/@?#\\]+\/?$/i.test(url) || !URL.canParse(url)) return null;
  const { protocol, hostname, origin } = new URL(url);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(hostname);
  return protocol === 'https:' || (protocol === 'http:' && local) ? origin : null;
}
