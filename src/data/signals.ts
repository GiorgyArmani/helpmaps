import type { SupabaseClient } from "@supabase/supabase-js";
import type { Signal } from "@/domain/scout";

/** Cuánto tiempo una señal sigue contando como «lo que está pasando». */
const DAYS = 30;

export async function fetchSignals(
  sb: SupabaseClient,
  emergencyId: string,
  region?: string,
): Promise<Signal[]> {
  let q = sb
    .from("signals")
    .select("key,topic,region,title,quote,source_url,source_name,published_at")
    .eq("emergency_id", emergencyId)
    .gte("published_at", new Date(Date.now() - DAYS * 86_400_000).toISOString())
    .order("published_at", { ascending: false })
    .limit(120);
  if (region) q = q.eq("region", region);
  const { data, error } = await q;
  // Una tabla que todavía no existe (db/26 sin correr) no puede tumbar la página.
  if (error || !data) return [];
  return data as Signal[];
}

export async function insertSignals(
  sb: SupabaseClient,
  emergencyId: string,
  signals: Signal[],
): Promise<number> {
  if (signals.length === 0) return 0;
  const { data, error } = await sb
    .from("signals")
    .upsert(
      signals.map((s) => ({ ...s, emergency_id: emergencyId })),
      { onConflict: "emergency_id,key", ignoreDuplicates: true },
    )
    .select("id");
  if (error) throw error;
  return data.length;
}
