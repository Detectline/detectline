/**
 * Development: forwards GitHub webhooks from a smee.io channel to the local api.
 * GitHub can't reach localhost; the App's Webhook URL is the smee channel, and this script forwards
 * the channel's events to http://localhost:<PORT>/webhooks/github.
 *
 *   pnpm --filter @detectline/api webhooks:dev
 *
 * The channel URL is read from SMEE_URL in the root .env (create one at https://smee.io).
 */
import { config } from "dotenv";
import { fileURLToPath } from "node:url";
import SmeeClient from "smee-client";

config({ path: fileURLToPath(new URL("../../../.env", import.meta.url)) });

const source = process.env.SMEE_URL;
if (!source) {
  console.error("SMEE_URL isn't set in .env. Create a channel at https://smee.io.");
  process.exit(1);
}

const target = `http://localhost:${process.env.PORT || 4000}/webhooks/github`;
const smee = new SmeeClient({ source, target, logger: console });
await smee.start();
console.log(`${source} -> ${target}`);
