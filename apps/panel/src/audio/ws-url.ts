/** The browser connects its audio through a path on the panel's origin. */
export type VoiceSocketTarget = { path: string };

/**
 * Build the audio URL from the address the visitor used to load the panel. The panel need not know the
 * deployed domain, port, or tunnel because voice uses the same origin. On a `https` page, use an encrypted
 * connection because the browser requires it.
 */
export function voiceSocketUrl(location: { protocol: string; host: string }, target: VoiceSocketTarget, token: string): string {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}${target.path}?token=${encodeURIComponent(token)}`;
}
