/** The origin to suggest for a URL that would do without its path. */
export function pathless(url: string) {
  if (!URL.canParse(url)) return null;
  const { username, password, search, hash, pathname, origin } = new URL(url);
  return username || password || search || hash || pathname === '/' ? null : serviceOrigin(origin);
}

export function serviceOrigin(url: string) {
  if (!/^https?:\/\/[^\s/@?#\\]+\/?$/i.test(url) || !URL.canParse(url)) return null;
  const { protocol, hostname, origin } = new URL(url);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(hostname);
  return protocol === 'https:' || (protocol === 'http:' && local) ? origin : null;
}
