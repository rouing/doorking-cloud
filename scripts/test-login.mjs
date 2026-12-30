import path from 'node:path';
import { DoorKingSession, getEntrySystems, getResidents } from '../dist/index.js';

// Load local .env if present (Node 26 built-in).
try {
  process.loadEnvFile(path.resolve(process.cwd(), '.env'));
} catch (err) {
  if (!(err instanceof Error) || !('code' in err) || err.code !== 'ENOENT') {
    throw err;
  }
}

const username = process.env.DK_USERNAME?.trim();
const password = process.env.DK_PASSWORD;

if (!username || !password) {
  console.error('Missing DK_USERNAME or DK_PASSWORD in doorking-cloud/.env');
  process.exit(1);
}

const headless = (process.env.DK_HEADLESS ?? 'true').toLowerCase() !== 'false';
const channel = process.env.DK_CHANNEL || undefined;
const executablePath = process.env.DK_EXECUTABLE_PATH || undefined;
const baseUrl = process.env.DK_BASE_URL || undefined;

console.log(`Testing DoorKingSession.login() (headless=${headless})...`);
const session = await DoorKingSession.login({
  username,
  password,
  headless,
  channel,
  executablePath,
  baseUrl,
});
try {
  await session.getSessionContext();
  console.log('Login succeeded.');

  const systems = await getEntrySystems(session);
  console.log(`Entry systems found: ${systems.length}`);

  if (systems.length > 0) {
    const residents = await getResidents(session, systems[0].id);
    console.log(`Residents loaded: ${residents.length}`);
    const systemsAgain = await getEntrySystems(session);
    console.log(`Entry systems after refresh: ${systemsAgain.length}`);
  }

  console.log('Testing logout()...');
  await session.logout();
  console.log('Logout succeeded.');
} finally {
  await session.close();
}
