# LayerPal relay

The push relay behind [LayerPal](https://github.com/pcamp96/layerpal): a Cloudflare Worker that turns Bambuddy notifications into iPhone push notifications and keeps LayerPal's Live Activity current.

Apple only accepts pushes for an app from a server that holds that app's APNs key. The TestFlight and App Store builds of LayerPal use a hosted copy of this relay. If you build LayerPal yourself, you run your own copy with your own key.

## How it works

1. LayerPal registers the phone at `POST /v1/register` and gets back a private webhook URL (`/v1/hook/<token>`).
2. The app adds that URL to your Bambuddy as a stock **Webhook** notification provider. If you use more than one Bambuddy server, each one gets the URL with that server's id on the end. Bambuddy doesn't need any changes.
3. When Bambuddy posts an event, the relay sends an APNs alert to the phone and refreshes the Live Activity.
4. While a print is running, a cron job checks each of your Bambuddy servers once a minute and updates the Lock Screen card. It uses a read-only API key for each server that the app hands over at `POST /v1/poll-credentials`. The keys are encrypted at rest with AES-GCM. If a printer or its server goes offline mid-print, that print leaves the card after 15 minutes without news and comes back when the server answers again.

The relay stores each phone's push tokens and, for each Bambuddy server the app sets up, its address and that read-only key. It also keeps the latest state of each printer's job for the Lock Screen card. It doesn't store print files, camera images or passwords. `DELETE /v1/devices/<token>` removes a phone and everything stored for it.

## What you need

- A Cloudflare account. The Workers free plan and D1 are enough for one person.
- A paid Apple Developer Program membership. Free provisioning can't receive push notifications.
- Node.js 20 or newer.
- Your own build of LayerPal, with your own bundle ID.

## Deploy your own

1. **Create an APNs key.** In the Apple Developer portal, go to Certificates, Identifiers & Profiles → Keys and create a key with **Apple Push Notifications service (APNs)** turned on. Download the `.p8` file (Apple only lets you download it once) and note its Key ID and your Team ID. One key works for both the sandbox and production APNs servers.

2. **Install and sign in.**

   ```sh
   npm install
   npx wrangler login
   ```

3. **Create the database.**

   ```sh
   npx wrangler d1 create layerpal-relay
   ```

   Copy the `database_id` it prints.

4. **Configure.** Copy `wrangler.toml` to `wrangler.prod.toml` (gitignored) and fill in `account_id`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID` (your LayerPal bundle ID) and `database_id`.

5. **Load the schema.**

   ```sh
   npx wrangler d1 execute layerpal-relay --remote --file schema.sql --config wrangler.prod.toml
   ```

6. **Add the secrets.** Use the same key for both environments unless you have separate ones.

   ```sh
   npx wrangler secret put APNS_SANDBOX_KEY_ID --config wrangler.prod.toml
   npx wrangler secret put APNS_SANDBOX_P8 --config wrangler.prod.toml        # paste the whole .p8 file
   npx wrangler secret put APNS_PRODUCTION_KEY_ID --config wrangler.prod.toml
   npx wrangler secret put APNS_PRODUCTION_P8 --config wrangler.prod.toml
   openssl rand -base64 32 | npx wrangler secret put POLL_KEY_SECRET --config wrangler.prod.toml
   ```

7. **Deploy.**

   ```sh
   npm run deploy:prod
   ```

   Check it with `curl https://layerpal-relay.<your-subdomain>.workers.dev/health`.

8. **Point LayerPal at it.** In the LayerPal repo, set `RELAY_URL` in `Config/Local.xcconfig` to your Worker's URL, run `xcodegen` and build.

Debug builds from Xcode register as `sandbox`; TestFlight and App Store builds register as `production`.

## Upgrading an existing database

`schema.sql` is the full schema for a new database. If yours was created from an older version, apply the files in `migrations/` that you haven't run yet, in order. For example, for `0004_multi_server.sql`:

```sh
npx wrangler d1 execute layerpal-relay --remote --file migrations/0004_multi_server.sql --config wrangler.prod.toml
```

`0004_multi_server.sql` lets a phone follow more than one Bambuddy server. It moves each phone's existing server into the new `poll_servers` table and rebuilds `prints`. Older versions of the Worker can't use the result, so deploy this version right after applying it.

## API

Request bodies are JSON.

- `POST /v1/register` with `device_token`, `environment` (`sandbox` or `production`) and optionally `push_to_start_token`, `relay_token` (to update an existing registration) and `live_activities` (`false` turns the Lock Screen card off). Returns `relay_token`, `webhook_url`, `push_ready`, `polling`, which is true when the relay has at least one Bambuddy server to check for the phone, and `polled_servers`, the `server_key` of each of those servers (`""` for the original one).
- `POST /v1/activity` with `relay_token` and `push_token`, the update token of the running Lock Screen card.
- `POST /v1/poll-credentials` with `relay_token`, `server_url` (https only) and `api_key`, and optionally:
  - `server_key`: the app's id for this Bambuddy server (letters, digits and hyphens, up to 64). Without it, the request is about the phone's only server, as in earlier versions of the app. Setting a server with a `server_key` at the same address replaces that earlier key-less entry; a different address is added alongside it.
  - `legacy_hook`: `true`, together with a `server_key`, when the phone's key-less webhook URL is the one installed in this server's Bambuddy (a phone set up before it could follow more than one server). Events posted to the key-less URL then count as this server's.

  Leave out `server_url` or `api_key` to stop checking that server and forget its printers.

  An upgraded app calls it once with `relay_token`, `server_key` and `adopt_legacy: true` to file its original server and that server's printers under that `server_key`, without sending the server's key again. Events posted to the key-less webhook URL then count as that server's too.
- `POST /v1/hook/<relay_token>` or `POST /v1/hook/<relay_token>/<server_key>`: where Bambuddy posts its webhook events. A server the app set up with a `server_key` gets the `webhook_url` from `register` with that `server_key` added as the last path segment. Alerts for a printer on a keyed server carry that `server_key`.
- `DELETE /v1/devices/<relay_token>` removes a phone.
- `GET /health` shows which APNs environments are set up and whether polling is turned on.

## Development

```sh
npm test           # vitest
npm run typecheck
```

## License

MIT. See [LICENSE](LICENSE).
