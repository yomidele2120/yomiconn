import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

const NETWORK_NAMES: Record<string, string> = { '1': 'MTN', '2': 'Airtel', '3': 'Glo', '4': '9mobile' };

interface Deal {
  network_id: string;
  network_name: string;
  size_mb: number;
  size_label: string;
  price: number;
  validity: string;
  provider_source: string;
  provider_label: string;
  provider_plan_id: string;
  name: string;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const admin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    const allDeals: Deal[] = [];

    // CheapDataHub plans from the synced catalog
    try {
      const { data: cdh } = await admin
        .from('provider_plans')
        .select('provider_source, provider_plan_id, name, size_mb, provider_cost, profit_amount, profit_percent, network_id, metadata')
        .eq('service_type', 'data')
        .eq('is_active', true)
        .eq('provider_source', 'cheapdatahub');
      for (const p of cdh || []) {
        const cost = Number(p.provider_cost);
        const price = Math.round((cost + Number(p.profit_amount) + (cost * Number(p.profit_percent) / 100)) * 100) / 100;
        const sizeMb = Number(p.size_mb) || 0;
        allDeals.push({
          network_id: String(p.network_id),
          network_name: NETWORK_NAMES[String(p.network_id)] || 'Unknown',
          size_mb: sizeMb,
          size_label: sizeMb >= 1024 ? `${(sizeMb / 1024).toFixed(sizeMb % 1024 === 0 ? 0 : 1)}GB` : `${sizeMb}MB`,
          price,
          validity: String((p.metadata as any)?.duration ?? ''),
          provider_source: 'cheapdatahub',
          provider_label: 'CheapDataHub',
          provider_plan_id: String(p.provider_plan_id),
          name: p.name || '',
        });
      }
    } catch (e) {
      console.error('[cheapest] CDH failed:', e);
    }

    // Prioritize 1GB (900–1200MB). If none, fall back to plans nearest 1GB.
    const oneGb = allDeals.filter((d) => d.size_mb >= 900 && d.size_mb <= 1200);
    let selected = oneGb;
    if (!selected.length) {
      selected = [...allDeals].sort((a, b) => Math.abs(a.size_mb - 1024) - Math.abs(b.size_mb - 1024)).slice(0, 12);
    }

    // Dedup by network — keep cheapest per network
    const perNet = new Map<string, Deal>();
    for (const d of selected.sort((a, b) => a.price - b.price)) {
      if (!perNet.has(d.network_id) || perNet.get(d.network_id)!.price > d.price) {
        perNet.set(d.network_id, d);
      }
    }
    const top = [...perNet.values()].sort((a, b) => a.price - b.price).slice(0, 4);

    return new Response(JSON.stringify({ deals: top, generated_at: new Date().toISOString() }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=1800' },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('get-cheapest-bundles error:', message);
    return new Response(JSON.stringify({ error: message, deals: [] }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
