import fs from "node:fs";
import path from "node:path";
import { DoorKingClient } from "../dist/index.js";

// Load .env if present (Node 20.12+ / 22+ built-in, with simple fallback)
const envPath = path.resolve(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envPath);
  } else {
    for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
      }
    }
  }
}

const username = process.env.DK_USERNAME?.trim();
const password = process.env.DK_PASSWORD;

if (!username || !password) {
  console.error("Missing DK_USERNAME or DK_PASSWORD in doorking-cloud-sdk/.env");
  process.exit(1);
}

const headless = (process.env.DK_HEADLESS ?? "true").toLowerCase() !== "false";
const channel = process.env.DK_CHANNEL || undefined;
const executablePath = process.env.DK_EXECUTABLE_PATH || undefined;
const baseUrl = process.env.DK_BASE_URL || undefined;

console.log(`Testing DoorKingClient.login() as "${username}" (headless=${headless}, channel=${channel ?? "auto"})...`);
const client = await DoorKingClient.login({ username, password, headless, channel, executablePath, baseUrl });
try {
  const session = await client.getSessionContext();
  console.log("Login succeeded! Session user:", session.userId, "timezone:", session.timezone);

  const systems = await client.getEntrySystems();
  console.log("Entry systems found:", systems.map((s) => `${s.id} (${s.entrySystemName})`));

  if (systems.length > 0) {
    const residents = await client.getResidents(systems[0].id);
    console.log(`Residents loaded for ${systems[0].id}: ${residents.length}`);
    const systemsAgain = await client.getEntrySystems();
    console.log(`Navigated back to EntrySystems: ${systemsAgain.length} system(s)`);
  }

  console.log("Testing logout()...");
  await client.logout();
  console.log("Logout succeeded! Final URL:", client.getPage().url());
} finally {
  await client.close();
}
