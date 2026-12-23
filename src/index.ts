// LayerPal push relay (Cloudflare Worker).
//
// Each phone registers here and gets a private webhook URL that goes into
// its Bambuddy as a stock "Webhook" notification provider. Bambuddy posts
// events to it; the relay turns them into APNs alerts.
//
// The Lock Screen card (one Live Activity for all active prints) is kept
// current by a once-a-minute check of each of the phone's Bambuddy servers,
// using a separate read-only API key per server that the app hands over at
// setup (AES-GCM encrypted at rest). Webhooks still trigger an immediate refresh.

import { type ApnsEnvironment, type ApnsKey, isDeadToken, sendPush } from "./apns";
import { open, seal } from "./crypto";
import {
  ACTIVITY_TYPE,
  type BambuddyWebhook,
  type PrintRow,
  type PrinterLite,
  type StatusLite,
  activityState,
  alertPayload,
  isActive,
  printUpdate,
  rowsFromStatuses,
  stateKey,
  wantsAlert,
} from "./events";
import { type PollCredentialsBody, adoptLegacy, hookServerKey, hookTarget, pollCredentials, sameServer } from "./servers";

export interface Env {
  DB: D1Database;
  APNS_TEAM_ID: string;
  APNS_BUNDLE_ID: string;
  APNS_SANDBOX_KEY_ID?: string;
  APNS_SANDBOX_P8?: string;
  APNS_PRODUCTION_KEY_ID?: string;
  APNS_PRODUCTION_P8?: string;
  POLL_KEY_SECRET?: string;
}

interface DeviceRow {
  relay_token: string;
  device_token: string;
  environment: ApnsEnvironment;
  start_token: string | null;
  last_state?: string | null;
  last_push_at?: number | null;
  /** Set when a push-to-start went out; cleared when nothing is printing. */
  start_sent_at?: number | null;
  /** The keyed server that key-less webhooks belong to (an upgraded phone's original server). */
  legacy_server_key?: string | null;
}

/** One Bambuddy server the relay polls for a phone. */
interface PollServer {
  relay_token: string;
  server_key: string;
  server_url: string;
  poll_key: string;
}

const HEX = /^[0-9a-f]{16,200}$/i;
const STALE_AFTER_S = 15 * 60;
const DISMISS_AFTER_S = 15 * 60;
/** Push at least this often while printing, even with no visible change. */
const HEARTBEAT_S = 5 * 60;
const MAX_BODY = 512 * 1024; // Bambuddy may include a base64 image we ignore
/** Cron fan-out cap per minute (subrequest budget). */
const MAX_POLLS_PER_RUN = 20;
/** The same budget counted in servers, for phones with several: each is two Bambuddy fetches plus a few D1 calls. */
const MAX_SERVER_POLLS_PER_RUN = 40;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

function apnsKey(env: Env, environment: ApnsEnvironment): ApnsKey | null {
  const keyId = environment === "sandbox" ? env.APNS_SANDBOX_KEY_ID : env.APNS_PRODUCTION_KEY_ID;
  const p8 = environment === "sandbox" ? env.APNS_SANDBOX_P8 : env.APNS_PRODUCTION_P8;
  return keyId && p8 && env.APNS_TEAM_ID ? { teamId: env.APNS_TEAM_ID, keyId, p8 } : null;
}

function newRelayToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function readJson<T>(req: Request): Promise<T | null> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY) return null;
  try {
    return (await req.json()) as T;
  } catch {
    return null;
  }
}

const DEVICE_COLS =
  "relay_token, device_token, environment, start_token, last_state, last_push_at, start_sent_at, legacy_server_key";
const PRINT_COLS = "printer, phase, progress, finish_at, job, updated_at, layer, total_layers";

async function getDevice(env: Env, relayToken: string): Promise<DeviceRow | null> {
  return env.DB.prepare(`SELECT ${DEVICE_COLS} FROM devices WHERE relay_token = ?`).bind(relayToken).first<DeviceRow>();
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && url.pathname === "/health") {
      return json({
        ok: true,
        sandbox: !!apnsKey(env, "sandbox"),
        production: !!apnsKey(env, "production"),
        polling: !!env.POLL_KEY_SECRET,
      });
    }
    if (req.method === "POST" && url.pathname === "/v1/register") return register(req, env, url);
    if (req.method === "POST" && url.pathname === "/v1/activity") return registerActivity(req, env);
    if (req.method === "POST" && url.pathname === "/v1/poll-credentials") return setPollCredentials(req, env);
    if (req.method === "DELETE" && parts[0] === "v1" && parts[1] === "devices" && parts[2]) {
      await deleteDevice(env, parts[2]);
      return new Response(null, { status: 204 });
    }
    const target = req.method === "POST" ? hookTarget(parts) : null;
    if (target) return "error" in target ? json({ error: target.error }, 400) : hook(req, env, target.relayToken, target.serverKey);
    return json({ error: "not found" }, 404);
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(pollAll(env));
  },
};

// MARK: Registration

async function deleteDevice(env: Env, relayToken: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM activities WHERE relay_token = ?").bind(relayToken),
    env.DB.prepare("DELETE FROM prints WHERE relay_token = ?").bind(relayToken),
    env.DB.prepare("DELETE FROM poll_servers WHERE relay_token = ?").bind(relayToken),
    env.DB.prepare("DELETE FROM devices WHERE relay_token = ?").bind(relayToken),
  ]);
}

async function register(req: Request, env: Env, url: URL): Promise<Response> {
  const body = await readJson<{
    device_token?: string;
    environment?: string;
    push_to_start_token?: string | null;
    relay_token?: string;
    live_activities?: boolean;
  }>(req);
  if (!body || !body.device_token || !HEX.test(body.device_token)) return json({ error: "bad device_token" }, 400);
  const environment = body.environment === "sandbox" ? "sandbox" : "production";
  const start = body.push_to_start_token && HEX.test(body.push_to_start_token) ? body.push_to_start_token : null;
  const now = Date.now();

  let token = body.relay_token && /^[0-9a-f]{48}$/.test(body.relay_token) ? body.relay_token : null;
  if (token && !(await getDevice(env, token))) token = null;
  if (token) {
    await env.DB.prepare(
      "UPDATE devices SET device_token = ?, environment = ?, start_token = COALESCE(?, start_token), updated_at = ? WHERE relay_token = ?",
    )
      .bind(body.device_token, environment, start, now, token)
      .run();
  } else {
    token = newRelayToken();
    await env.DB.prepare(
      "INSERT INTO devices (relay_token, device_token, environment, start_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(token, body.device_token, environment, start, now, now)
      .run();
  }
  if (body.live_activities === false) {
    // User switched the Lock Screen card off: forget how to start one and stop refreshing.
    await env.DB.batch([
      env.DB.prepare("UPDATE devices SET start_token = NULL, last_state = NULL WHERE relay_token = ?").bind(token),
      env.DB.prepare("DELETE FROM activities WHERE relay_token = ?").bind(token),
      env.DB.prepare("DELETE FROM prints WHERE relay_token = ?").bind(token),
    ]);
  }
  const polled = await env.DB.prepare("SELECT server_key FROM poll_servers WHERE relay_token = ?")
    .bind(token)
    .all<{ server_key: string }>();
  const polledServers = polled.results.map((r) => r.server_key);
  return json({
    relay_token: token,
    webhook_url: `${url.origin}/v1/hook/${token}`,
    push_ready: !!apnsKey(env, environment),
    polling: polledServers.length > 0,
    // Which servers the relay checks for this phone ("" is the original server), so the app can fill gaps.
    polled_servers: polledServers,
  });
}

/** The app hands over a server's URL + a read-only Bambuddy key for status polling, one server at a time. */
async function setPollCredentials(req: Request, env: Env): Promise<Response> {
  if (!env.POLL_KEY_SECRET) return json({ error: "polling not configured" }, 503);
  const body = await readJson<PollCredentialsBody>(req);
  if (!body?.relay_token || !(await getDevice(env, body.relay_token))) return json({ error: "unknown device" }, 404);
  const token = body.relay_token;
  // The single-server key used to live on devices; poll_servers holds it now, so drop the old copy.
  const clearOldCopy = env.DB.prepare("UPDATE devices SET server_url = NULL, poll_key = NULL WHERE relay_token = ?").bind(token);
  const adopt = adoptLegacy(body);
  if (adopt) {
    if ("error" in adopt) return json({ error: adopt.error }, 400);
    await env.DB.batch([...adoptOriginal(env, token, adopt.serverKey), clearOldCopy]);
    return new Response(null, { status: 204 });
  }
  const creds = pollCredentials(body);
  if ("error" in creds) return json({ error: creds.error }, 400);
  const forget = (serverKey: string) => [
    env.DB.prepare("DELETE FROM poll_servers WHERE relay_token = ? AND server_key = ?").bind(token, serverKey),
    env.DB.prepare("DELETE FROM prints WHERE relay_token = ? AND server_key = ?").bind(token, serverKey),
  ];
  if (!creds.server) {
    await env.DB.batch([
      ...forget(creds.serverKey),
      clearOldCopy,
      // Key-less webhooks go back to the original server once the server they belonged to is gone.
      env.DB.prepare("UPDATE devices SET legacy_server_key = NULL WHERE relay_token = ? AND legacy_server_key = ?").bind(
        token,
        creds.serverKey,
      ),
    ]);
    return new Response(null, { status: 204 });
  }
  const sealed = await seal(env.POLL_KEY_SECRET, creds.server.apiKey);
  const original = creds.serverKey
    ? await env.DB.prepare("SELECT server_url FROM poll_servers WHERE relay_token = ? AND server_key = ''")
        .bind(token)
        .first<{ server_url: string }>()
    : null;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO poll_servers (relay_token, server_key, server_url, poll_key, last_poll_error, updated_at) " +
        "VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT(relay_token, server_key) DO UPDATE SET server_url = excluded.server_url, " +
        "poll_key = excluded.poll_key, last_poll_error = NULL, updated_at = excluded.updated_at",
    ).bind(token, creds.serverKey, creds.server.url, sealed, Date.now()),
    // An upgraded app re-registering its original server under a real key: without this it'd be polled (and shown)
    // twice. A different server is a second one, and the original keeps being polled.
    ...(original && sameServer(original.server_url, creds.server.url) ? forget("") : []),
    clearOldCopy,
    // The upgraded phone's webhook still uses the key-less URL in this server's Bambuddy.
    ...(creds.legacyHook
      ? [env.DB.prepare("UPDATE devices SET legacy_server_key = ? WHERE relay_token = ?").bind(creds.serverKey, token)]
      : []),
  ]);
  return new Response(null, { status: 204 });
}

/** Files the phone's original ('') server, its printers and its key-less webhooks under serverKey. Safe to repeat. */
function adoptOriginal(env: Env, token: string, serverKey: string): D1PreparedStatement[] {
  return [
    // Its credentials move to the key, unless the app has already set that server up under it (then the keyed row wins).
    env.DB.prepare(
      "UPDATE poll_servers SET server_key = ? WHERE relay_token = ? AND server_key = '' " +
        "AND NOT EXISTS (SELECT 1 FROM poll_servers WHERE relay_token = ? AND server_key = ?)",
    ).bind(serverKey, token, token, serverKey),
    env.DB.prepare("DELETE FROM poll_servers WHERE relay_token = ? AND server_key = ''").bind(token),
    // Its printers move too, except where the keyed server already has a row for that printer.
    env.DB.prepare(
      "DELETE FROM prints WHERE relay_token = ? AND server_key = '' " +
        "AND printer IN (SELECT printer FROM prints WHERE relay_token = ? AND server_key = ?)",
    ).bind(token, token, serverKey),
    env.DB.prepare("UPDATE prints SET server_key = ? WHERE relay_token = ? AND server_key = ''").bind(serverKey, token),
    env.DB.prepare("UPDATE devices SET legacy_server_key = ? WHERE relay_token = ?").bind(serverKey, token),
  ];
}

async function registerActivity(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ relay_token?: string; push_token?: string }>(req);
  if (!body?.relay_token || !body.push_token || !HEX.test(body.push_token)) {
    return json({ error: "relay_token and push_token are required" }, 400);
  }
  if (!(await getDevice(env, body.relay_token))) {
    console.log(JSON.stringify({ at: "activity-register", ok: false, reason: "unknown device" }));
    return json({ error: "unknown device" }, 404);
  }
  console.log(JSON.stringify({ at: "activity-register", ok: true, token: body.push_token.slice(0, 8) }));
  await env.DB.batch([
    // One all-prints card per phone: a new token replaces the old ones.
    env.DB.prepare("DELETE FROM activities WHERE relay_token = ? AND push_token != ?").bind(body.relay_token, body.push_token),
    env.DB.prepare(
      "INSERT INTO activities (push_token, relay_token, printer, created_at) VALUES (?, ?, '*', ?) ON CONFLICT(push_token) DO NOTHING",
    ).bind(body.push_token, body.relay_token, Date.now()),
    env.DB.prepare("UPDATE devices SET last_state = NULL WHERE relay_token = ?").bind(body.relay_token),
  ]);
  return new Response(null, { status: 204 });
}

// MARK: Webhooks

function upsertPrint(env: Env, relayToken: string, serverKey: string, r: PrintRow): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO prints (relay_token, server_key, ${PRINT_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ` +
      "ON CONFLICT(relay_token, server_key, printer) DO UPDATE SET phase = excluded.phase, progress = excluded.progress, " +
      // Keep the last known ETA / job / layers when an event doesn't carry them.
      "finish_at = CASE WHEN excluded.finish_at > 0 OR excluded.phase NOT IN ('printing','paused','preparing','error') " +
      "THEN excluded.finish_at ELSE prints.finish_at END, " +
      "job = CASE WHEN excluded.job != '' THEN excluded.job ELSE prints.job END, " +
      "layer = CASE WHEN excluded.layer > 0 THEN excluded.layer ELSE prints.layer END, " +
      "total_layers = CASE WHEN excluded.total_layers > 0 THEN excluded.total_layers ELSE prints.total_layers END, " +
      "updated_at = excluded.updated_at",
  ).bind(relayToken, serverKey, r.printer, r.phase, r.progress, r.finish_at, r.job, r.updated_at, r.layer ?? 0, r.total_layers ?? 0);
}

async function hook(req: Request, env: Env, relayToken: string, pathKey: string): Promise<Response> {
  const device = await getDevice(env, relayToken);
  if (!device) return json({ error: "unknown device" }, 404);
  const serverKey = hookServerKey(pathKey, device.legacy_server_key);
  const w = await readJson<BambuddyWebhook>(req);
  if (!w) return json({ error: "expected Bambuddy generic webhook JSON" }, 400);
  const key = apnsKey(env, device.environment);
  if (!key) return json({ error: `relay has no ${device.environment} APNs key yet` }, 503);

  const nowS = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE devices SET last_hook_at = ? WHERE relay_token = ?").bind(Date.now(), relayToken).run();

  const results: string[] = [];
  const update = printUpdate(w, nowS);
  console.log(JSON.stringify({ at: "hook", event: w.event, phase: update?.phase ?? null }));
  let started = false;
  if (update) {
    await upsertPrint(env, relayToken, serverKey, update).run();
    const r = await syncActivity(env, key, device, nowS, { force: true, starter: update.printer });
    results.push(`activity:${r}`);
    started = r === "started";
  }
  // Start/progress normally only feed the card; if no card could be started, notify instead.
  if (wantsAlert(w.event) || (w.event === "print_start" && !started)) results.push(await alert(env, key, device, w, serverKey));
  return json({ ok: true, results });
}

async function alert(env: Env, key: ApnsKey, device: DeviceRow, w: BambuddyWebhook, serverKey: string): Promise<string> {
  const r = await sendPush(key, device.device_token, alertPayload(w, serverKey), {
    environment: device.environment,
    bundleId: env.APNS_BUNDLE_ID,
  });
  if (isDeadToken(r)) {
    await deleteDevice(env, device.relay_token);
    return `alert:dead(${r.reason})`;
  }
  return r.ok ? "alert:sent" : `alert:failed(${r.status} ${r.reason})`;
}

// MARK: Polling

async function pollAll(env: Env): Promise<void> {
  if (!env.POLL_KEY_SECRET) return;
  // Phones with a server to poll that have a card running, or could start one.
  const { results: devices } = await env.DB.prepare(
    `SELECT ${DEVICE_COLS} FROM devices WHERE EXISTS (SELECT 1 FROM poll_servers s WHERE s.relay_token = devices.relay_token) ` +
      "AND (start_token IS NOT NULL OR EXISTS (SELECT 1 FROM activities a WHERE a.relay_token = devices.relay_token)) " +
      "ORDER BY COALESCE(last_push_at, 0) ASC LIMIT ?",
  )
    .bind(MAX_POLLS_PER_RUN)
    .all<DeviceRow>();
  const servers = new Map<string, PollServer[]>();
  if (devices.length) {
    const { results } = await env.DB.prepare(
      `SELECT relay_token, server_key, server_url, poll_key FROM poll_servers WHERE relay_token IN (${devices.map(() => "?").join(", ")}) ` +
        "ORDER BY server_key",
    )
      .bind(...devices.map((d) => d.relay_token))
      .all<PollServer>();
    for (const s of results) servers.set(s.relay_token, [...(servers.get(s.relay_token) ?? []), s]);
  }
  // Stalest phones first, until the server budget runs out.
  let budget = MAX_SERVER_POLLS_PER_RUN;
  const polls: Promise<string>[] = [];
  for (const d of devices) {
    if (budget <= 0) break;
    const mine = (servers.get(d.relay_token) ?? []).slice(0, budget);
    budget -= mine.length;
    if (mine.length) polls.push(pollDevice(env, d, mine));
  }
  const results = await Promise.allSettled(polls);
  console.log(JSON.stringify({ at: "poll", results: results.map((r) => (r.status === "fulfilled" ? r.value : String(r.reason))) }));
}

/** Polls each of the phone's servers, then brings its card up to date once. */
async function pollDevice(env: Env, device: DeviceRow, servers: PollServer[]): Promise<string> {
  const key = apnsKey(env, device.environment);
  const secret = env.POLL_KEY_SECRET;
  if (!key || !secret) return "skip";
  const nowS = Math.floor(Date.now() / 1000);
  const polled = await Promise.allSettled(servers.map((s) => pollServer(env, secret, s, nowS)));
  const errors = polled.flatMap((r) => (r.status === "rejected" ? [`error:${r.reason}`] : []));
  // Nothing new from any server: leave the card alone so it goes stale, as it would with one server.
  if (errors.length === servers.length) return errors.join(" ");
  try {
    return [await syncActivity(env, key, device, nowS, { force: false }), ...errors].join(" ");
  } catch (e) {
    return [`error:${e}`, ...errors].join(" ");
  }
}

/** Refreshes one server's rows in prints and records how the poll went. Throws if the server couldn't be read. */
async function pollServer(env: Env, secret: string, s: PollServer, nowS: number): Promise<void> {
  const setError = (error: string) =>
    env.DB.prepare("UPDATE poll_servers SET last_poll_error = ? WHERE relay_token = ? AND server_key = ?").bind(
      error,
      s.relay_token,
      s.server_key,
    );
  // updated_at tells a print that went quiet from one only webhooks report (see isQuiet).
  const setAnswered = () =>
    env.DB.prepare("UPDATE poll_servers SET last_poll_error = NULL, updated_at = ? WHERE relay_token = ? AND server_key = ?").bind(
      nowS * 1000,
      s.relay_token,
      s.server_key,
    );
  try {
    const apiKey = await open(secret, s.poll_key);
    const server = s.server_url;
    const get = async <T>(path: string): Promise<T> => {
      const res = await fetch(new URL(`api/v1/${path}`, server), {
        // "-" = the user's Bambuddy has login turned off.
        headers: apiKey === "-" ? { "User-Agent": "LayerPal-Relay/1.0" } : { "X-API-Key": apiKey, "User-Agent": "LayerPal-Relay/1.0" },
      });
      if (!res.ok) throw new Error(`${path} returned HTTP ${res.status}`);
      return (await res.json()) as T;
    };
    const printers = await get<PrinterLite[]>("printers/");
    const ids = printers.filter((p) => p.is_active !== false).map((p) => p.id);
    const statuses = ids.length ? await get<StatusLite[]>(`bulk/printer-statuses?ids=${ids.join(",")}`) : [];

    // Only this server's rows: a same-named printer on another server is a different printer.
    const { results: existingRows } = await env.DB.prepare(`SELECT ${PRINT_COLS} FROM prints WHERE relay_token = ? AND server_key = ?`)
      .bind(s.relay_token, s.server_key)
      .all<PrintRow>();
    const existing = new Map(existingRows.map((r) => [r.printer, r]));
    const rows = rowsFromStatuses(printers, statuses, existing, nowS);
    await env.DB.batch([...rows.map((r) => upsertPrint(env, s.relay_token, s.server_key, r)), setAnswered()]);
  } catch (e) {
    await setError(String(e).slice(0, 300)).run();
    throw e;
  }
}

// MARK: Card sync

/** Brings the phone's single all-prints card in line with the prints table. */
async function syncActivity(
  env: Env,
  key: ApnsKey,
  device: DeviceRow,
  nowS: number,
  opts: { force: boolean; starter?: string },
): Promise<string> {
  const { results: rows } = await env.DB.prepare(
    `SELECT server_key, ${PRINT_COLS}, (SELECT s.updated_at / 1000 FROM poll_servers s ` +
      "WHERE s.relay_token = prints.relay_token AND s.server_key = prints.server_key) AS polled_at FROM prints WHERE relay_token = ?",
  )
    .bind(device.relay_token)
    .all<PrintRow>();
  const state = activityState(rows, nowS);
  const anyActive = state.prints.some((p) => isActive(p.phase));
  const changeKey = stateKey(state);
  const changed = changeKey !== device.last_state;
  const { results: tokens } = await env.DB.prepare("SELECT push_token FROM activities WHERE relay_token = ?")
    .bind(device.relay_token)
    .all<{ push_token: string }>();

  // Routine refreshes at priority 5 (Apple's budget-friendly lane); real changes at 10.
  const send = (token: string, aps: Record<string, unknown>) =>
    sendPush(
      key,
      token,
      { aps: { timestamp: nowS, "content-state": state, ...aps } },
      {
        environment: device.environment,
        bundleId: env.APNS_BUNDLE_ID,
        pushType: "liveactivity",
        priority: opts.force || changed ? 10 : 5,
      },
    );
  const remember = () =>
    env.DB.prepare("UPDATE devices SET last_state = ?, last_push_at = ? WHERE relay_token = ?")
      .bind(changeKey, nowS, device.relay_token)
      .run();

  if (tokens.length > 0) {
    if (anyActive) {
      if (!opts.force && !changed && nowS - (device.last_push_at ?? 0) < HEARTBEAT_S) return "unchanged";
      for (const t of tokens) {
        const r = await send(t.push_token, { event: "update", "stale-date": nowS + STALE_AFTER_S });
        if (!r.ok) console.log(JSON.stringify({ at: "update", token: t.push_token.slice(0, 8), status: r.status, reason: r.reason }));
        if (isDeadToken(r)) await env.DB.prepare("DELETE FROM activities WHERE push_token = ?").bind(t.push_token).run();
      }
      await remember();
      return "updated";
    }
    for (const t of tokens) await send(t.push_token, { event: "end", "dismissal-date": nowS + DISMISS_AFTER_S });
    console.log(JSON.stringify({ at: "end", tokens: tokens.length, phases: rows.map((r) => r.phase) }));
    await env.DB.batch([
      env.DB.prepare("DELETE FROM activities WHERE relay_token = ?").bind(device.relay_token),
      env.DB.prepare("DELETE FROM prints WHERE relay_token = ? AND phase NOT IN ('printing','paused','preparing','error')").bind(
        device.relay_token,
      ),
      env.DB.prepare("UPDATE devices SET last_state = NULL, start_sent_at = NULL WHERE relay_token = ?").bind(device.relay_token),
    ]);
    return "ended";
  }

  if (!anyActive) {
    if (device.start_sent_at) {
      await env.DB.prepare("UPDATE devices SET start_sent_at = NULL WHERE relay_token = ?").bind(device.relay_token).run();
    }
    return "none";
  }
  // A card was already started this session but its update token never reached us
  // (the app wasn't woken to register it). Starting another just stacks frozen cards.
  if (device.start_sent_at) return "start-pending";

  if (device.start_token) {
    const lead = state.prints.find((p) => isActive(p.phase));
    const who = opts.starter ?? lead?.printer ?? "A printer";
    const r = await send(device.start_token, {
      event: "start",
      // iOS 18+: without this the started card never gets an update token, so the
      // relay can't refresh or end it (Apple: "Construct the payload that starts a Live Activity").
      "input-push-token": 1,
      "attributes-type": ACTIVITY_TYPE,
      attributes: { title: "Prints" },
      "stale-date": nowS + STALE_AFTER_S,
      alert: { title: `${who} is printing`, body: lead?.jobName || "Print started" },
    });
    console.log(JSON.stringify({ at: "start", status: r.status, reason: r.reason }));
    if (isDeadToken(r)) {
      await env.DB.prepare("UPDATE devices SET start_token = NULL WHERE relay_token = ?").bind(device.relay_token).run();
      return "none";
    }
    if (r.ok) {
      await remember();
      await env.DB.prepare("UPDATE devices SET start_sent_at = ? WHERE relay_token = ?").bind(nowS, device.relay_token).run();
    }
    return r.ok ? "started" : `none(${r.status} ${r.reason})`;
  }
  return "none";
}
