import { NextResponse } from "next/server";
import { waitUntil } from "@vercel/functions";
import nacl from "tweetnacl";
import { createServiceClient } from "@/lib/supabase/service";

const PARTY_SLUG = "new-west-progressives";
const PUBLIC_KEY = process.env.DISCORD_PUBLIC_KEY ?? "";

function verifySignature(signature: string, timestamp: string, rawBody: string): boolean {
  if (!PUBLIC_KEY) return false;
  try {
    return nacl.sign.detached.verify(
      Buffer.from(timestamp + rawBody),
      Buffer.from(signature, "hex"),
      Buffer.from(PUBLIC_KEY, "hex"),
    );
  } catch {
    return false;
  }
}

/** Import approved entries into status_updates (the DB trigger syncs promises). */
async function approveEntries(indices: number[] | "all"): Promise<string> {
  const supabase = createServiceClient();

  const { data: pending } = await supabase
    .from("triage_pending")
    .select("*")
    .eq("decided", false)
    .order("created_at", { ascending: true });

  if (!pending?.length) return "No pending entries to approve.";

  const selected = indices === "all"
    ? pending
    : indices.map((i) => pending[i]).filter(Boolean);

  const { data: party } = await supabase
    .from("parties")
    .select("id")
    .eq("slug", PARTY_SLUG)
    .single();
  if (!party) return "Party not found.";

  let imported = 0;
  let skipped = 0;
  for (const e of selected) {
    const { data: promise } = await supabase
      .from("promises")
      .select("id")
      .eq("party_id", party.id)
      .eq("title", e.promise)
      .maybeSingle();
    if (!promise) {
      skipped++;
      continue;
    }
    const { error } = await supabase.from("status_updates").insert({
      promise_id: promise.id,
      status: e.status,
      summary: e.summary,
      evidence_url: e.evidence_url,
      evidence_source: e.evidence_source,
      dated_on: e.dated_on,
    });
    if (error) {
      skipped++;
      continue;
    }
    imported++;
    await supabase.from("triage_pending").update({ decided: true, approved: true }).eq("id", e.id);
  }

  return `✅ Approved ${imported}${skipped ? ` (${skipped} skipped)` : ""} of ${selected.length} entries.`;
}

export async function POST(req: Request) {
  if (!PUBLIC_KEY) {
    return NextResponse.json(
      { error: "DISCORD_PUBLIC_KEY not configured" },
      { status: 500 },
    );
  }

  const signature = req.headers.get("x-signature-ed25519") ?? "";
  const timestamp = req.headers.get("x-signature-timestamp") ?? "";
  const rawBody = await req.text();

  if (!verifySignature(signature, timestamp, rawBody)) {
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  const interaction = JSON.parse(rawBody) as {
    type: number;
    application_id?: string;
    token?: string;
    data?: { name?: string; options?: Array<{ name: string; value?: string }> };
  };

  // PING handshake.
  if (interaction.type === 1) {
    return NextResponse.json({ type: 1 });
  }

  // Slash command — defer, do the work, then follow up (avoids Discord's 3s timeout).
  if (interaction.type === 2 && interaction.data?.name === "approve") {
    const value =
      interaction.data.options?.find((o) => o.name === "entries")?.value ?? "all";
    const indices = value === "all"
      ? ("all" as const)
      : value
          .split(",")
          .map((s) => parseInt(s.trim(), 10) - 1)
          .filter((n) => !Number.isNaN(n) && n >= 0);

    const applicationId = interaction.application_id;
    const token = interaction.token;
    waitUntil(
      (async () => {
        try {
          const message = await approveEntries(indices);
          console.log("approve result:", message);
          if (applicationId && token) {
            const res = await fetch(
              `https://discord.com/api/v10/webhooks/${applicationId}/${token}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ content: message }),
              },
            );
            console.log("follow-up status:", res.status, await res.text());
          } else {
            console.error("missing application_id/token:", applicationId, token);
          }
        } catch (e) {
          console.error("approve follow-up failed:", e);
        }
      })(),
    );

    return NextResponse.json({ type: 5 }); // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
  }

  return NextResponse.json({ type: 1 });
}
