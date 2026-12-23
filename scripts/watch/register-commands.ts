/**
 * Registers the Discord slash command(s) for this app.
 * Usage: npm run discord:register
 * Requires DISCORD_APP_ID + DISCORD_BOT_TOKEN in .env.local.
 */

try {
  process.loadEnvFile(".env.local");
} catch {}

const APP_ID = process.env.DISCORD_APP_ID;
const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;

const ENTRIES_OPTION = {
  name: "entries",
  description: "e.g. 'all' or '1,3' (1-based, as listed in the digest)",
  type: 3, // STRING
  required: false,
};

const COMMANDS = [
  {
    name: "approve",
    description: "Approve pending triage entries for import",
    options: [ENTRIES_OPTION],
  },
  {
    name: "reject",
    description: "Dismiss pending entries (rehash / opinion / not evidence)",
    options: [ENTRIES_OPTION],
  },
  {
    name: "expand",
    description: "Show a short summary of what each pending entry would import",
    options: [ENTRIES_OPTION],
  },
  {
    name: "source",
    description: "Show the evidence sources for each pending entry to review",
    options: [ENTRIES_OPTION],
  },
  {
    name: "pending",
    description: "List what's still waiting for review (with duplicate flags)",
  },
];

async function main() {
  if (!APP_ID || !BOT_TOKEN) {
    throw new Error("DISCORD_APP_ID or DISCORD_BOT_TOKEN not set");
  }
  const res = await fetch(
    `https://discord.com/api/v10/applications/${APP_ID}/commands`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bot ${BOT_TOKEN}`,
      },
      body: JSON.stringify(COMMANDS),
    },
  );
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`register failed: HTTP ${res.status} ${JSON.stringify(body)}`);
  }
  console.log(`Registered ${Array.isArray(body) ? body.length : "?"} command(s).`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
