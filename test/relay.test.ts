import { describe, expect, it } from "vitest";
import { p8ToDer, providerToken } from "../src/apns";
import { open, seal } from "../src/crypto";
import {
  POLLED_MAX_AGE_S,
  type PrintRow,
  RECENT_DONE_S,
  WEBHOOK_MAX_AGE_S,
  activityState,
  alertPayload,
  parseMinutes,
  printUpdate,
  rowsFromStatuses,
  stateKey,
  wantsAlert,
} from "../src/events";
import { adoptLegacy, hookServerKey, hookTarget, pollCredentials, sameServer } from "../src/servers";

async function makeP8(): Promise<{ pem: string; pub: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  const b64 = btoa(String.fromCharCode(...der));
  const pem = `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
  return { pem, pub: pair.publicKey };
}

function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

describe("APNs provider token", () => {
  it("is a valid ES256 JWT with kid/iss/iat, even from a mashed one-line .p8", async () => {
    const { pem, pub } = await makeP8();
    const mashed = pem.replace(/\n/g, " ");
    expect(p8ToDer(mashed)).toEqual(p8ToDer(pem));

    const jwt = await providerToken({ teamId: "TEAM123456", keyId: "KEYAAAAAA1", p8: mashed }, 1_000_000_000);
    const [h, c, sig] = jwt.split(".");
    expect(JSON.parse(new TextDecoder().decode(b64urlDecode(h)))).toEqual({ alg: "ES256", kid: "KEYAAAAAA1" });
    expect(JSON.parse(new TextDecoder().decode(b64urlDecode(c)))).toEqual({ iss: "TEAM123456", iat: 1_000_000 });
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pub,
      b64urlDecode(sig),
      new TextEncoder().encode(`${h}.${c}`),
    );
    expect(ok).toBe(true);
    expect(await providerToken({ teamId: "TEAM123456", keyId: "KEYAAAAAA1", p8: pem }, 1_000_000_000 + 600_000)).toBe(jwt);
  });
});

describe("Bambuddy webhook mapping", () => {
  const now = 1_800_000_000;

  it("parses Bambuddy durations", () => {
    expect(parseMinutes("2h 5m")).toBe(125);
    expect(parseMinutes("45m")).toBe(45);
    expect(parseMinutes("Unknown")).toBe(0);
  });

  it("turns start/progress/end events into print state", () => {
    expect(printUpdate({ event: "print_start", printer: "X2D", filename: "Benchy", estimated_time: "1h 30m" }, now)).toMatchObject({
      printer: "X2D",
      phase: "printing",
      progress: 0,
      finish_at: now + 90 * 60,
      job: "Benchy",
    });
    expect(printUpdate({ event: "print_progress", printer: "X2D", progress: "50", remaining_time: "45m" }, now)).toMatchObject({
      progress: 50,
      finish_at: now + 45 * 60,
    });
    expect(printUpdate({ event: "print_complete", printer: "X2D" }, now)).toMatchObject({ phase: "finished", progress: 100 });
    expect(printUpdate({ event: "printer_offline", printer: "X2D" }, now)).toBeNull();
  });

  it("only notifies (vs. updating the card) for events that need attention", () => {
    expect(wantsAlert("print_start")).toBe(false);
    expect(wantsAlert("print_progress")).toBe(false);
    expect(wantsAlert("print_complete")).toBe(true);
  });

  it("builds a card: problems first, then soonest finish, with counts and an animatable start", () => {
    const rows: PrintRow[] = [
      { printer: "P2S", phase: "printing", progress: 20, finish_at: now + 3600, job: "Vase", updated_at: now, layer: 40, total_layers: 200 },
      { printer: "H3C", phase: "finished", progress: 100, finish_at: 0, job: "Gear", updated_at: now - 60 },
      { printer: "X2D", phase: "printing", progress: 80, finish_at: now + 600, job: "Benchy", updated_at: now },
      { printer: "A1", phase: "paused", progress: 10, finish_at: now + 900, job: "Clip", updated_at: now },
      { printer: "Old", phase: "finished", progress: 100, finish_at: 0, job: "Old", updated_at: now - RECENT_DONE_S - 1 },
    ];
    const s = activityState(rows, now);
    expect(s.prints.map((p) => p.printer)).toEqual(["A1", "X2D", "P2S", "H3C"]);
    expect([s.printing, s.paused, s.errors]).toEqual([2, 1, 0]);
    const p2s = s.prints.find((p) => p.printer === "P2S")!;
    expect(p2s).toMatchObject({ layer: 40, totalLayers: 200, finishAt: now + 3600 });
    // 20% done with 60 min left => 75 min total => started 15 min ago
    expect(p2s.startAt).toBe(now - 15 * 60);
    expect(s.prints.find((p) => p.printer === "A1")!.startAt).toBe(0); // paused bars don't animate
  });

  it("leaves out an active print that has gone quiet, sooner when its server has answered since", () => {
    const row = (age: number, more: Partial<PrintRow>): PrintRow => ({
      printer: "X1C",
      phase: "printing",
      progress: 40,
      finish_at: now + 36_000,
      job: "Bracket",
      updated_at: now - age,
      ...more,
    });
    const shown = (r: PrintRow) => activityState([r], now).printing === 1;
    // Read every minute: the last poll that answered was the row's, or a later one its printer wasn't in.
    expect(shown(row(POLLED_MAX_AGE_S, { polled_at: now - POLLED_MAX_AGE_S }))).toBe(true);
    expect(shown(row(POLLED_MAX_AGE_S + 1, { polled_at: now - POLLED_MAX_AGE_S - 1 }))).toBe(false);
    expect(shown(row(POLLED_MAX_AGE_S + 1, { polled_at: now }))).toBe(false);
    // From webhooks only: until well past the expected finish.
    for (const polled_at of [undefined, null, now - 90_000]) {
      expect(shown(row(30_000, { polled_at }))).toBe(true);
      expect(shown(row(30_000, { polled_at, finish_at: now - WEBHOOK_MAX_AGE_S - 1 }))).toBe(false);
      expect(shown(row(WEBHOOK_MAX_AGE_S, { polled_at, finish_at: 0 }))).toBe(true);
      expect(shown(row(WEBHOOK_MAX_AGE_S + 1, { polled_at, finish_at: 0 }))).toBe(false);
    }
  });

  it("maps a bulk status snapshot to card rows (ignoring idle printers and the auth-lock HMS)", () => {
    const printers = [
      { id: 1, name: "X2D" },
      { id: 2, name: "P2S" },
      { id: 3, name: "H3C" },
      { id: 4, name: "Spare", is_active: false },
    ];
    const statuses = [
      { id: 1, connected: true, state: "RUNNING", progress: 42.6, remaining_time: 30, layer_num: 12, total_layers: 90, subtask_name: "Big_Benchy",
        hms_errors: [{ severity: 1, full_code: "0500050000010007" }] },
      { id: 2, connected: true, state: "IDLE" },
      { id: 3, connected: true, state: "FINISH", subtask_name: "Gear" },
    ];
    const existing = new Map<string, PrintRow>([
      ["H3C", { printer: "H3C", phase: "printing", progress: 90, finish_at: now + 60, job: "Gear", updated_at: now - 60 }],
    ]);
    const rows = rowsFromStatuses(printers, statuses, existing, now);
    expect(rows).toEqual([
      { printer: "X2D", phase: "printing", progress: 43, finish_at: now + 1800, job: "Big Benchy", updated_at: now, layer: 12, total_layers: 90 },
      { printer: "H3C", phase: "finished", progress: 100, finish_at: 0, job: "Gear", updated_at: now, layer: 0, total_layers: 0 },
    ]);
    const faulted = rowsFromStatuses(printers, [{ ...statuses[0], hms_errors: [{ severity: 1, full_code: "0300120000010001" }] }], new Map(), now);
    expect(faulted[0].phase).toBe("error");
  });

  it("change key ignores the clock but not progress", () => {
    const rows: PrintRow[] = [{ printer: "X2D", phase: "printing", progress: 50, finish_at: now + 600, job: "B", updated_at: now }];
    const a = stateKey(activityState(rows, now));
    expect(stateKey(activityState(rows, now + 30))).toBe(a);
    expect(stateKey(activityState([{ ...rows[0], progress: 51 }], now))).not.toBe(a);
  });

  it("keeps the Live Activity payload well under APNs' 4 KB limit with a full farm", () => {
    const rows: PrintRow[] = Array.from({ length: 80 }, (_, i) => ({
      printer: `Farm printer number ${i}`,
      phase: i % 9 === 0 ? "paused" : "printing",
      progress: i,
      finish_at: now + i * 600,
      job: "A fairly long project name for a multi-plate print job",
      updated_at: now,
      layer: 100,
      total_layers: 400,
    }));
    const s = activityState(rows, now);
    expect(s.printing + s.paused).toBe(80);
    expect(JSON.stringify({ aps: { timestamp: now, event: "update", "content-state": s } }).length).toBeLessThan(2000);
  });

  it("seals and opens poll keys", async () => {
    const secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    const sealed = await seal(secret, "bb_example_key");
    expect(sealed).not.toContain("bb_example");
    expect(await open(secret, sealed)).toBe("bb_example_key");
  });

  it("builds alert payloads the app understands, with the MakerWorld nudge", () => {
    const p = alertPayload({
      event: "print_complete",
      title: "Print complete",
      message: "Benchy finished",
      printer: "X2D",
      finish_photo_url: "https://b/photo.jpg",
      makerworld_url: "https://makerworld.com/en/models/1",
      image: "aGVsbG8=",
    }) as { aps: Record<string, unknown>; bambuddy: Record<string, unknown> };
    expect(p.aps.category).toBe("MAKERWORLD_MAKE");
    expect(p.aps["mutable-content"]).toBe(1);
    expect(p.bambuddy).toEqual({
      event_type: "print_complete",
      printer_name: "X2D",
      image_url: "https://b/photo.jpg",
      makerworld_url: "https://makerworld.com/en/models/1",
    });
    expect(JSON.stringify(p).length).toBeLessThan(4096);
  });
});

describe("More than one Bambuddy server", () => {
  const now = 1_800_000_000;
  const home = { server_key: "0f3c2a9e-1111-4c1b-9a51-6a0e5d1b2c3d" };
  const shop = { server_key: "7d1e4b20-2222-4f0a-8c3e-9b8a7c6d5e4f" };
  const x1c = (server: { server_key: string }, phase: string): PrintRow => ({
    printer: "X1C",
    phase,
    progress: 50,
    finish_at: now + 600,
    job: "Bracket",
    updated_at: now,
    ...server,
  });

  it("keeps same-named printers on two servers as separate rows, tagged with their server", () => {
    const s = activityState([x1c(shop, "printing"), x1c(home, "printing")], now);
    expect(s.prints.map((p) => [p.server, p.printer])).toEqual([
      [home.server_key, "X1C"],
      [shop.server_key, "X1C"],
    ]);
    expect(s.printing).toBe(2);
  });

  it("only tags rows from a keyed server", () => {
    const s = activityState(
      [
        { ...x1c(home, "printing"), printer: "A1" },
        { ...x1c({ server_key: "" }, "printing"), printer: "P1S" },
        { printer: "Mini", phase: "printing", progress: 5, finish_at: now + 600, job: "Clip", updated_at: now },
      ],
      now,
    );
    const byPrinter = Object.fromEntries(s.prints.map((p) => [p.printer, p]));
    expect(byPrinter.A1.server).toBe(home.server_key);
    // The original server's rows look exactly as they did before servers had keys.
    for (const name of ["P1S", "Mini"]) expect(byPrinter[name]).not.toHaveProperty("server");
  });

  it("change key tells same-named printers on different servers apart", () => {
    const homePaused = stateKey(activityState([x1c(home, "paused"), x1c(shop, "printing")], now));
    const shopPaused = stateKey(activityState([x1c(home, "printing"), x1c(shop, "paused")], now));
    expect(homePaused).not.toBe(shopPaused);
    // Rows from the original server keep the key they had before servers existed.
    const legacy: PrintRow = { printer: "X2D", phase: "printing", progress: 50, finish_at: now + 600, job: "B", updated_at: now };
    expect(stateKey(activityState([{ ...legacy, server_key: "" }], now))).toBe(stateKey(activityState([legacy], now)));
  });

  it("only treats a printer as stopping if it was on the card for the same server", () => {
    const printers = [{ id: 7, name: "X1C" }];
    const idle = [{ id: 7, connected: true, state: "IDLE" }];
    const homeRows = new Map([["X1C", x1c(home, "printing")]]);
    expect(rowsFromStatuses(printers, idle, homeRows, now)).toMatchObject([{ printer: "X1C", phase: "stopped" }]);
    expect(rowsFromStatuses(printers, idle, new Map(), now)).toEqual([]);
  });

  it("reads poll credentials in today's shape as the original server", () => {
    expect(pollCredentials({ relay_token: "t", server_url: "https://bambuddy.example.test/sub", api_key: "bb_k" })).toEqual({
      serverKey: "",
      server: { url: "https://bambuddy.example.test/sub/", apiKey: "bb_k" },
      legacyHook: false,
    });
    expect(pollCredentials({ relay_token: "t", server_url: "https://bambuddy.example.test", api_key: "bb_k", server_key: "" })).toMatchObject({
      serverKey: "",
      server: { url: "https://bambuddy.example.test/" },
    });
    // No URL or key: stop polling that server.
    expect(pollCredentials({ relay_token: "t" })).toEqual({ serverKey: "", server: null, legacyHook: false });
    expect(pollCredentials({ relay_token: "t", server_url: "http://bambuddy.example.test", api_key: "bb_k" })).toHaveProperty("error");
    expect(pollCredentials({ relay_token: "t", server_url: "not a url", api_key: "bb_k" })).toEqual({ error: "bad server_url" });
  });

  it("reads a server_key, and ignores a server_name", () => {
    // A name in the request is ignored: the app keeps server names on the phone.
    const body = {
      relay_token: "t",
      server_url: "https://shop.example.test/",
      api_key: "bb_k",
      server_key: shop.server_key,
      server_name: "Workshop",
    };
    expect(pollCredentials(body)).toEqual({
      serverKey: shop.server_key,
      server: { url: "https://shop.example.test/", apiKey: "bb_k" },
      legacyHook: false,
    });
    expect(pollCredentials({ relay_token: "t", server_key: home.server_key })).toEqual({
      serverKey: home.server_key,
      server: null,
      legacyHook: false,
    });
    expect(pollCredentials({ relay_token: "t", server_key: "A-Z-0-9" })).toMatchObject({ serverKey: "A-Z-0-9" });
  });

  it("rejects malformed server_keys", () => {
    for (const server_key of ["has space", "under_score", "../hook", "a".repeat(65), 42 as unknown as string]) {
      expect(pollCredentials({ relay_token: "t", server_url: "https://bambuddy.example.test", api_key: "bb_k", server_key })).toEqual({
        error: "bad server_key",
      });
    }
    expect(pollCredentials({ relay_token: "t", server_key: "a".repeat(64) })).toMatchObject({ serverKey: "a".repeat(64) });
  });

  it("only lets a keyed server replace the original entry when it's the same server", () => {
    const original = "https://bambuddy.example.test/";
    const keyed = (server_url: string) => {
      const creds = pollCredentials({ relay_token: "t", server_url, api_key: "bb_k", server_key: shop.server_key });
      if ("error" in creds || !creds.server) throw new Error("expected credentials");
      return creds.server.url;
    };
    // Same server, however the app writes the URL: the '' entry goes.
    expect(sameServer(original, keyed("https://bambuddy.example.test"))).toBe(true);
    expect(sameServer(original, keyed("https://BAMBUDDY.example.test:443/"))).toBe(true);
    expect(sameServer("https://bambuddy.example.test/sub/", keyed("https://bambuddy.example.test/sub"))).toBe(true);
    // A second server: the '' entry stays.
    expect(sameServer(original, keyed("https://shop.example.test/"))).toBe(false);
    expect(sameServer(original, keyed("https://bambuddy.example.test/other/"))).toBe(false);
    expect(sameServer(original, keyed("https://bambuddy.example.test:8443/"))).toBe(false);
    expect(sameServer("not a url", original)).toBe(false);
  });

  it("reads a request to file the original server under a key", () => {
    expect(adoptLegacy({ relay_token: "t", server_key: home.server_key, adopt_legacy: true })).toEqual({ serverKey: home.server_key });
    // URL and key are ignored: the relay already has the original server's.
    expect(
      adoptLegacy({ relay_token: "t", server_key: home.server_key, adopt_legacy: true, server_url: "https://x.example.test", api_key: "bb_k" }),
    ).toEqual({ serverKey: home.server_key });
    for (const server_key of [undefined, "", "not_a_key", "a".repeat(65)]) {
      expect(adoptLegacy({ relay_token: "t", server_key, adopt_legacy: true })).toEqual({ error: "bad server_key" });
    }
    // Anything but a real true is an ordinary poll-credentials request.
    expect(adoptLegacy({ relay_token: "t", server_key: home.server_key })).toBeNull();
    expect(adoptLegacy({ relay_token: "t", server_key: home.server_key, adopt_legacy: false })).toBeNull();
    expect(adoptLegacy({ relay_token: "t", server_key: home.server_key, adopt_legacy: "true" as unknown as boolean })).toBeNull();
  });

  it("reads both webhook path forms", () => {
    const parts = (path: string) => path.split("/").filter(Boolean);
    expect(hookTarget(parts("/v1/hook/abc123"))).toEqual({ relayToken: "abc123", serverKey: "" });
    expect(hookTarget(parts(`/v1/hook/abc123/${shop.server_key}`))).toEqual({ relayToken: "abc123", serverKey: shop.server_key });
    expect(hookTarget(parts("/v1/hook/abc123/not_a_key"))).toEqual({ error: "bad server_key" });
    expect(hookTarget(parts("/v1/hook/abc123/has%20space"))).toEqual({ error: "bad server_key" });
    expect(hookTarget(parts("/v1/hook/abc123/key/extra"))).toBeNull();
    expect(hookTarget(parts("/v1/hook"))).toBeNull();
    expect(hookTarget(parts("/v1/register"))).toBeNull();
  });

  it("tags alerts from a keyed server with its key, and leaves the original server's as they were", () => {
    const w = { event: "print_failed", title: "Print failed", message: "Spaghetti", printer: "X1C" };
    const original = alertPayload(w) as { aps: Record<string, unknown>; bambuddy: Record<string, unknown> };
    expect(original.aps["thread-id"]).toBe("printer-X1C");
    expect(original.bambuddy).toEqual({ event_type: "print_failed", printer_name: "X1C" });
    expect(alertPayload(w, "")).toEqual(original);

    const keyed = alertPayload(w, shop.server_key) as { aps: Record<string, unknown>; bambuddy: Record<string, unknown> };
    expect(keyed.aps["thread-id"]).toBe(`printer-${shop.server_key}-X1C`);
    expect(keyed.bambuddy).toEqual({ event_type: "print_failed", server_key: shop.server_key, printer_name: "X1C" });
    expect(keyed.aps.alert).toEqual(original.aps.alert);
  });

  it("files an upgraded phone's key-less webhooks under the server the app says they come from", () => {
    const creds = { relay_token: "t", server_url: "https://home.example.test", api_key: "bb_k" };
    expect(pollCredentials({ ...creds, server_key: home.server_key, legacy_hook: true })).toMatchObject({ legacyHook: true });
    // Only for a keyed server, and only for a real true.
    expect(pollCredentials({ ...creds, legacy_hook: true })).toMatchObject({ serverKey: "", legacyHook: false });
    expect(pollCredentials({ ...creds, server_key: home.server_key })).toMatchObject({ legacyHook: false });
    expect(pollCredentials({ ...creds, server_key: home.server_key, legacy_hook: "true" as unknown as boolean })).toMatchObject({
      legacyHook: false,
    });

    // Key-less path: the legacy server when one is set, the original server otherwise.
    expect(hookServerKey("", home.server_key)).toBe(home.server_key);
    expect(hookServerKey("", null)).toBe("");
    expect(hookServerKey("", undefined)).toBe("");
    // A keyed path is always that server's.
    expect(hookServerKey(shop.server_key, home.server_key)).toBe(shop.server_key);

    const w = { event: "print_failed", title: "Print failed", message: "Spaghetti", printer: "X1C" };
    const p = alertPayload(w, hookServerKey("", home.server_key)) as { aps: Record<string, unknown>; bambuddy: Record<string, unknown> };
    expect(p.aps["thread-id"]).toBe(`printer-${home.server_key}-X1C`);
    expect(p.bambuddy.server_key).toBe(home.server_key);
  });
});
