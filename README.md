# LayerPal relay

The push relay behind [LayerPal](https://github.com/pcamp96/layerpal): a Cloudflare Worker that turns Bambuddy notifications into iPhone push notifications and keeps LayerPal's Live Activity current.

Apple only accepts pushes for an app from a server that holds that app's APNs key. The TestFlight and App Store builds of LayerPal use a hosted copy of this relay. If you build LayerPal yourself, you run your own copy with your own key.

## How it works

1. LayerPal registers the phone at `POST /v1/register` and gets back a private webhook URL (`/v1/hook/<token>`).
2. The app adds that URL to your Bambuddy as a stock **Webhook** notification provider. Bambuddy doesn't need any changes.
3. When Bambuddy posts an event, the relay sends an APNs alert to the phone and refreshes the Live Activity.
4. While a print is running, a cron job checks your Bambuddy's status once a minute and updates the Lock Screen card. It uses a read-only API key that the app hands over at `POST /v1/poll-credentials`. The key is encrypted at rest with AES-GCM.

The relay stores each phone's push tokens, its Bambuddy address and that read-only key. It doesn't store print files, camera images or passwords. `DELETE /v1/devices/<token>` removes a phone.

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

`schema.sql` is the full schema for a new database. If yours was created from an older version, apply the files in `migrations/` that you haven't run yet, in order:

```sh
npx wrangler d1 execute layerpal-relay --remote --file migrations/0002_polling.sql --config wrangler.prod.toml
```

## Development

```sh
npm test           # vitest
npm run typecheck
```

## License

MIT. See [LICENSE](LICENSE).
