import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

const codeSchema = z.string().regex(/^[A-Z0-9]{6,16}$/);

function makeCode() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

async function getAdmin() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

/** Ensure a participant row exists for this visitor code. Optionally set referred_by. */
export const ensureParticipant = createServerFn({ method: "POST" })
  .inputValidator((input) =>
    z
      .object({
        code: codeSchema.optional(),
        ref: codeSchema.optional(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    const supabase = await getAdmin();
    let code = data.code;

    // Pick a fresh code if none / collision
    if (!code) {
      for (let i = 0; i < 5; i++) {
        const candidate = makeCode();
        const { data: existing } = await supabase
          .from("participants")
          .select("code")
          .eq("code", candidate)
          .maybeSingle();
        if (!existing) {
          code = candidate;
          break;
        }
      }
      if (!code) throw new Error("Could not allocate referral code");
    }

    // Validate ref exists and isn't self
    let referredBy: string | null = null;
    if (data.ref && data.ref !== code) {
      const { data: refRow } = await supabase
        .from("participants")
        .select("code")
        .eq("code", data.ref)
        .maybeSingle();
      if (refRow) referredBy = refRow.code;
    }

    // Upsert: if row exists keep referred_by, else create with referredBy
    const { data: existing } = await supabase
      .from("participants")
      .select("code, wallet, substack_opened, minted, referred_by")
      .eq("code", code)
      .maybeSingle();

    if (!existing) {
      const { data: inserted, error } = await supabase
        .from("participants")
        .insert({ code, referred_by: referredBy })
        .select("code, wallet, substack_opened, minted, referred_by")
        .single();
      if (error) throw new Error(error.message);
      return inserted;
    }

    // Backfill referred_by if missing
    if (!existing.referred_by && referredBy) {
      const { data: updated, error } = await supabase
        .from("participants")
        .update({ referred_by: referredBy })
        .eq("code", code)
        .select("code, wallet, substack_opened, minted, referred_by")
        .single();
      if (error) throw new Error(error.message);
      return updated;
    }

    return existing;
  });

/** Attach a wallet to a participant code. */
export const linkWallet = createServerFn({ method: "POST" })
  .inputValidator((input) =>
    z.object({ code: codeSchema, wallet: z.string().min(4).max(80) }).parse(input),
  )
  .handler(async ({ data }) => {
    const supabase = await getAdmin();
    const { error } = await supabase
      .from("participants")
      .update({ wallet: data.wallet.toLowerCase() })
      .eq("code", data.code);
    if (error && !/duplicate/i.test(error.message)) throw new Error(error.message);
    return { ok: true };
  });

/** Mark Substack as opened for a participant; credits the referrer automatically (referred_by lookup). */
export const markSubstackOpened = createServerFn({ method: "POST" })
  .inputValidator((input) => z.object({ code: codeSchema }).parse(input))
  .handler(async ({ data }) => {
    const supabase = await getAdmin();
    const { error } = await supabase
      .from("participants")
      .update({ substack_opened: true })
      .eq("code", data.code);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

/** Get current stats for a code: count of referrals that opened Substack, plus self state. */
export const getStats = createServerFn({ method: "POST" })
  .inputValidator((input) => z.object({ code: codeSchema }).parse(input))
  .handler(async ({ data }) => {
    const supabase = await getAdmin();
    const [{ data: me }, { count }] = await Promise.all([
      supabase
        .from("participants")
        .select("code, wallet, substack_opened, minted, referred_by")
        .eq("code", data.code)
        .maybeSingle(),
      supabase
        .from("participants")
        .select("code", { count: "exact", head: true })
        .eq("referred_by", data.code)
        .eq("substack_opened", true),
    ]);
    return { me, referrals: count ?? 0 };
  });

/** Mint Phase 1 — records the reservation. Swap in on-chain call later. */
export const mintPhase1 = createServerFn({ method: "POST" })
  .inputValidator((input) =>
    z
      .object({ code: codeSchema, wallet: z.string().min(4).max(80) })
      .parse(input),
  )
  .handler(async ({ data }) => {
    const supabase = await getAdmin();
    const wallet = data.wallet.toLowerCase();

    // Verify eligibility server-side
    const { data: me } = await supabase
      .from("participants")
      .select("code, substack_opened, minted")
      .eq("code", data.code)
      .maybeSingle();
    if (!me) throw new Error("Participant not found");
    if (me.minted) return { ok: true, alreadyMinted: true };
    if (!me.substack_opened) throw new Error("Read the Substack first");

    const { count } = await supabase
      .from("participants")
      .select("code", { count: "exact", head: true })
      .eq("referred_by", data.code)
      .eq("substack_opened", true);
    if ((count ?? 0) < 2) throw new Error("Need 2 referrals to mint");

    const { error } = await supabase
      .from("participants")
      .update({ minted: true, minted_at: new Date().toISOString(), wallet })
      .eq("code", data.code);
    if (error) throw new Error(error.message);

    return { ok: true, alreadyMinted: false };
  });

/** Dashboard read — list of all participants with their referral counts. */
export const listDashboard = createServerFn({ method: "GET" }).handler(async () => {
  const supabase = await getAdmin();
  const { data: rows, error } = await supabase
    .from("participants")
    .select("code, wallet, substack_opened, minted, minted_at, referred_by, created_at")
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw new Error(error.message);

  // Tally credited referrals per code
  const credits = new Map<string, number>();
  for (const r of rows ?? []) {
    if (r.referred_by && r.substack_opened) {
      credits.set(r.referred_by, (credits.get(r.referred_by) ?? 0) + 1);
    }
  }
  return (rows ?? []).map((r) => ({
    ...r,
    referrals: credits.get(r.code) ?? 0,
  }));
});
