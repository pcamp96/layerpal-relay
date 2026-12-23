// The whole Worker, as deployed, against an in-memory database and stand-ins for Bambuddy and Apple.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../schema.sql?raw";
import { type ActivityState, POLLED_MAX_AGE_S, WEBHOOK_MAX_AGE_S } from "../src/events";
import worker, { type Env } from "../src/index";

const HOME = "0f3c2a9e-1111-4c1b-9a51-6a0e5d1b2c3d";
const SHOP = "7d1e4b20-2222-4f0a-8c3e-9b8a7c6d5e4f";
const START = 1_800_000_000;

/** The part of D1 the relay uses, on SQLite. */
function d1(): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const prepare = (sql: string, values: (string | number | null)[] = []) => ({
    bind: (...v: (string | number | null)[]) => prepare(sql, v),
    first: async () => db.prepare(sql).get(...values) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...values) }),
    run: async () => db.prepare(sql).run(...values),
  });
  return { prepare, batch: async (all: { run(): Promise<unknown> }[]) => Promise.all(all.map((s) => s.run())) } as unknown as D1Database;
}

async function p8(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return btoa(String.fromCharCode(...new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer)));
}

interface Push {
  token: string;
  event: string;
  state: ActivityState;
}

describe("The Lock Screen card with two servers", () => {
  /** What each server's printers are doing; null: the server is offline. */
  let farms: Record<string, { name: string; state: string; remaining: number; connected?: boolean }[] | null>;
  let pushes: Push[];
  let env: Env;
  let relayToken: string;

  const post = async (path: string, body: unknown) => {
    const res = await worker.fetch(new Request(`https://relay.example.test${path}`, { method: "POST", body: JSON.stringify(body) }), env);
    expect(res.ok).toBe(true);
    return res.status === 204 ? null : await res.json();
  };
  /** Runs the cron job once a minute for this long. */
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      vi.setSystemTime(Date.now() + 60_000);
      const jobs: Promise<unknown>[] = [];
      await worker.scheduled({} as ScheduledController, env, { waitUntil: (p: Promise<unknown>) => jobs.push(p) } as unknown as ExecutionContext);
      await Promise.all(jobs);
    }
  };
  const lastPush = () => pushes[pushes.length - 1];
  const onCard = () => lastPush().state.prints.map((p) => `${p.server === HOME ? "home" : "shop"} ${p.printer} ${p.phase}`).sort();

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: START * 1000 });
    vi.spyOn(console, "log").mockImplementation(() => {});
    pushes = [];
    farms = {
      "home.example.test": [{ name: "X1C", state: "RUNNING", remaining: 600 }],
      "shop.example.test": [{ name: "P1S", state: "RUNNING", remaining: 600 }],
    };
    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.hostname.endsWith("push.apple.com")) {
        const { aps } = JSON.parse(String(init?.body));
        pushes.push({ token: url.pathname.split("/").pop()!, event: aps.event ?? "alert", state: aps["content-state"] });
        return new Response(null, { status: 200 });
      }
      const farm = farms[url.hostname];
      if (!farm) throw new TypeError("connection refused");
      if (url.pathname === "/api/v1/printers/") return Response.json(farm.map((p, id) => ({ id, name: p.name })));
      return Response.json(
        farm.map((p, id) => ({ id, connected: p.connected ?? true, state: p.state, progress: 40, remaining_time: p.remaining, subtask_name: "Bracket" })),
      );
    });
    env = {
      DB: d1(),
      APNS_TEAM_ID: "TEAM123456",
      APNS_BUNDLE_ID: "app.example",
      APNS_PRODUCTION_KEY_ID: `KEY${Math.random()}`,
      APNS_PRODUCTION_P8: await p8(),
      POLL_KEY_SECRET: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
    };
    const phone = { device_token: "a".repeat(64), environment: "production", push_to_start_token: "b".repeat(64) };
    relayToken = ((await post("/v1/register", phone)) as { relay_token: string }).relay_token;
    for (const [server_key, host] of [[HOME, "home"], [SHOP, "shop"]]) {
      await post("/v1/poll-credentials", { relay_token: relayToken, server_url: `https://${host}.example.test`, api_key: "bb_k", server_key });
    }
    await post("/v1/activity", { relay_token: relayToken, push_token: "c".repeat(64) });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("drops the prints of a server that goes offline, so the card can end", async () => {
    await pass(1);
    expect(onCard()).toEqual(["home X1C printing", "shop P1S printing"]);

    // A short outage changes nothing.
    farms["shop.example.test"] = null;
    await pass(10);
    expect(onCard()).toEqual(["home X1C printing", "shop P1S printing"]);

    await pass(POLLED_MAX_AGE_S / 60 - 9);
    expect(onCard()).toEqual(["home X1C printing"]);
    expect(lastPush().state.printing).toBe(1);

    // The other server's print finishes: nothing is active any more.
    farms["home.example.test"] = [{ name: "X1C", state: "FINISH", remaining: 0 }];
    await pass(1);
    expect(lastPush().event).toBe("end");
    expect(onCard()).toEqual(["home X1C finished"]);
    const sent = pushes.length;
    await pass(30);
    expect(pushes.length).toBe(sent);
  });

  it("shows the print again when its server comes back", async () => {
    await pass(1);
    farms["shop.example.test"] = null;
    await pass(30);
    expect(onCard()).toEqual(["home X1C printing"]);
    farms["shop.example.test"] = [{ name: "P1S", state: "RUNNING", remaining: 500 }];
    await pass(1);
    expect(onCard()).toEqual(["home X1C printing", "shop P1S printing"]);
  });

  it("drops the print of a printer that goes offline while its server still answers", async () => {
    await pass(1);
    farms["shop.example.test"]![0].connected = false;
    await pass(POLLED_MAX_AGE_S / 60 + 1);
    expect(onCard()).toEqual(["home X1C printing"]);
  });

  it("keeps a print that only webhooks report between its events, and not forever", async () => {
    // The shop's Bambuddy posts to the relay but can't be reached from it.
    farms["shop.example.test"] = null;
    await pass(1);
    const event = { event: "print_start", printer: "P1S", filename: "Vase", estimated_time: "5h 0m" };
    await post(`/v1/hook/${relayToken}/${SHOP}`, event);
    await pass(5 * 60);
    expect(onCard()).toContain("shop P1S printing");
    await pass(WEBHOOK_MAX_AGE_S / 60 + 1);
    expect(onCard()).toEqual(["home X1C printing"]);
  });
});
