// A phone can follow more than one Bambuddy server. The app tells them apart
// with a server_key (a UUID); "" is the phone's original server, from before
// there could be more than one.

const SERVER_KEY = /^[A-Za-z0-9-]{1,64}$/;

export const isServerKey = (s: string) => SERVER_KEY.test(s);

/** The base URL the relay polls a server at: its origin and path, with one trailing slash. */
const pollBase = (server: URL) => server.origin + server.pathname.replace(/\/?$/, "/");

/** POST /v1/poll-credentials body. */
export interface PollCredentialsBody {
  relay_token?: string;
  server_url?: string;
  api_key?: string;
  /** Absent or "" for the original server. */
  server_key?: string;
  /** With a server_key: this server is the one the phone's key-less webhook URL is installed in. */
  legacy_hook?: boolean;
  /** With a server_key: file the phone's original ('') server, and its printers, under that key. */
  adopt_legacy?: boolean;
}

/** What a poll-credentials request asks for: poll a server with this key, or stop polling it (server null). */
export interface PollCredentials {
  serverKey: string;
  server: { url: string; apiKey: string } | null;
  /** Key-less webhooks belong to this (keyed) server. */
  legacyHook: boolean;
}

export function pollCredentials(body: PollCredentialsBody): PollCredentials | { error: string } {
  const serverKey = body.server_key ?? "";
  if (typeof serverKey !== "string" || (serverKey !== "" && !isServerKey(serverKey))) return { error: "bad server_key" };
  const legacyHook = body.legacy_hook === true && serverKey !== "";
  if (!body.server_url || !body.api_key) return { serverKey, server: null, legacyHook };
  let server: URL;
  try {
    server = new URL(body.server_url);
  } catch {
    return { error: "bad server_url" };
  }
  if (server.protocol !== "https:") return { error: "Bambuddy must be reachable over https for background updates" };
  return {
    serverKey,
    server: { url: pollBase(server), apiKey: body.api_key },
    legacyHook,
  };
}

/**
 * An upgraded app filing the phone's original server under that server's key (it can't send the
 * server's read-only key again). Null when the request isn't one; server_url and api_key are ignored.
 */
export function adoptLegacy(body: PollCredentialsBody): { serverKey: string } | { error: string } | null {
  if (body.adopt_legacy !== true) return null;
  return typeof body.server_key === "string" && isServerKey(body.server_key) ? { serverKey: body.server_key } : { error: "bad server_key" };
}

/** Whether two server URLs are the same server once normalised the way the relay stores them. */
export function sameServer(a: string, b: string): boolean {
  try {
    return pollBase(new URL(a)) === pollBase(new URL(b));
  } catch {
    return false;
  }
}

/** POST /v1/hook/<relay_token>[/<server_key>]: whose webhook a path is (server_key "" for the key-less form), or null if it isn't one. */
export function hookTarget(parts: string[]): { relayToken: string; serverKey: string } | { error: string } | null {
  if (parts[0] !== "v1" || parts[1] !== "hook" || !parts[2] || parts.length > 4) return null;
  const serverKey = parts[3] ?? "";
  if (serverKey && !isServerKey(serverKey)) return { error: "bad server_key" };
  return { relayToken: parts[2], serverKey };
}

/**
 * The server a webhook belongs to. The key-less form is the original server's, unless the
 * phone was upgraded and the app said which keyed server that webhook is installed in.
 */
export const hookServerKey = (pathKey: string, legacyServerKey?: string | null) => pathKey || legacyServerKey || "";
