import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

const CDH_BASE = 'https://www.cheapdatahub.ng/api';

// Frontend network_id → CDH key prefix
const DATA_NETWORKS: Record<string, string> = {
  '1': 'mtn', '2': 'airtel', '3': 'glo', '4': '9mobile',
};
const CABLE_PROVIDERS = ['dstv', 'gotv', 'startimes'];

// Default profit defaults (preserved from previous useAppSettings tiers)
const DEFAULT_DATA_PROFIT_1_3GB = 30;
const DEFAULT_DATA_PROFIT_4GB_PLUS = 50;
const DEFAULT_CABLE_PROFIT = 100;

function parseSizeMB(sizeStr: string): number {
  const lower = (sizeStr || '').toLowerCase().trim();
  const num = parseFloat(lower);
  if (isNaN(num)) return 0;
  if (lower.includes('tb')) return num * 1024 * 1024;
  if (lower.includes('gb')) return num * 1024;
  return num; // MB
}

function defaultProfitForData(sizeMB: number): number {
  const gb = sizeMB / 1024;
  if (gb >= 4) return DEFAULT_DATA_PROFIT_4GB_PLUS;
  if (gb >= 1) return DEFAULT_DATA_PROFIT_1_3GB;
  return 0;
}

interface SyncedPlan {
  service_type: 'data' | 'cable';
  network_id: string;
  provider_source: string;
  provider_plan_id: string;
  name: string;
  size_mb: number | null;
  provider_cost: number;
  default_profit: number;
  metadata: Record<string, any>;
  unavailable?: boolean;
}


async function fetchCatalog(path: string): Promise<any> {
  const res = await fetch(`${CDH_BASE}${path}`, {
    headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0 (YomiConnect catalog sync)' },
  });
  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); }
  catch { throw new Error(`CheapDataHub ${path} returned non-JSON (HTTP ${res.status}) — they may be blocking server requests`); }
  if (String(data?.status) !== 'true') throw new Error(`CheapDataHub ${path} failed: ${data?.message || 'HTTP ' + res.status}`);
  return data;
}

async function fetchDataPlans(): Promise<SyncedPlan[]> {
  const data = await fetchCatalog('/bundles_list/?format=json');

  const out: SyncedPlan[] = [];
  for (const [netId, netKey] of Object.entries(DATA_NETWORKS)) {
    const raw = data[`${netKey}_bundles`] || [];
    for (const b of raw) {
      const sizeMB = parseSizeMB(b.size || '0');
      out.push({
        service_type: 'data',
        network_id: netId,
        provider_source: 'cheapdatahub',
        provider_plan_id: String(b.id),
        name: `${b.size} ${b.plan_type?.name || ''} (${/day/i.test(String(b.duration)) ? b.duration : `${b.duration} Days`})`.replace(/\s+/g, ' ').trim(),
        size_mb: sizeMB || null,
        provider_cost: Number(b.price) || 0,
        // CheapDataHub prefixes plans it can't sell with "(Unavailable)"
        unavailable: /unavailable/i.test(String(b.size || '')),
        default_profit: defaultProfitForData(sizeMB),
        metadata: { duration: b.duration, plan_type: b.plan_type?.name, raw_size: b.size },
      });
    }
  }
  return out;
}

async function fetchCablePlans(): Promise<SyncedPlan[]> {
  const data = await fetchCatalog('/cable_list/?format=json');

  const out: SyncedPlan[] = [];
  for (const provider of CABLE_PROVIDERS) {
    const raw = data[`${provider}_plans`] || [];
    for (const p of raw) {
      out.push({
        service_type: 'cable',
        network_id: provider,
        provider_source: 'cheapdatahub',
        provider_plan_id: String(p.id),
        name: p.plan_name || 'Plan',
        size_mb: null,
        provider_cost: Number(p.plan_price) || 0,
        default_profit: DEFAULT_CABLE_PROFIT,
        metadata: {},
      });
    }
  }
  return out;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const admin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    // Only admins (or the service role, e.g. a scheduled job) may sync the catalog
    const authHeader = req.headers.get('Authorization') || '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    if (authHeader !== `Bearer ${serviceKey}`) {
      const { data: { user } } = await admin.auth.getUser(authHeader.replace(/^Bearer\s+/i, ''));
      const { data: isAdmin } = user
        ? await admin.rpc('has_role', { _user_id: user.id, _role: 'admin' })
        : { data: false };
      if (!isAdmin) {
        return new Response(JSON.stringify({ error: 'Admins only' }), {
          status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    const [dataPlans, cablePlans] = await Promise.all([fetchDataPlans(), fetchCablePlans()]);
    const allPlans = [...dataPlans, ...cablePlans];
    const now = new Date().toISOString();

    let inserted = 0;
    let updated = 0;

    for (const p of allPlans) {
      // Upsert preserving existing profit_amount / profit_percent
      const { data: existing, error: findErr } = await admin
        .from('provider_plans')
        .select('id, profit_amount, profit_percent')
        .eq('service_type', p.service_type)
        .eq('provider_source', p.provider_source)
        .eq('provider_plan_id', p.provider_plan_id)
        .maybeSingle();
      if (findErr) throw new Error(`Database error: ${findErr.message}`);

      if (existing) {
        await admin
          .from('provider_plans')
          .update({
            name: p.name,
            network_id: p.network_id,
            size_mb: p.size_mb,
            provider_cost: p.provider_cost,
            is_active: !p.unavailable,
            last_synced_at: now,
            metadata: p.metadata,
            // profit_amount / profit_percent preserved
          })
          .eq('id', existing.id);
        updated++;
      } else {
        const { error: insErr } = await admin.from('provider_plans').insert({
          service_type: p.service_type,
          network_id: p.network_id,
          provider_source: p.provider_source,
          provider_plan_id: p.provider_plan_id,
          name: p.name,
          size_mb: p.size_mb,
          provider_cost: p.provider_cost,
          profit_amount: p.default_profit,
          profit_percent: 0,
          is_active: !p.unavailable,
          last_synced_at: now,
          metadata: p.metadata,
        });
        if (insErr) throw new Error(`Could not save plan ${p.provider_plan_id}: ${insErr.message}`);
        inserted++;
      }
    }

    // Disable plans that were not seen in this sync (per service_type + source)
    const seenIds = allPlans.map(p => p.provider_plan_id);
    const { data: disabled } = await admin
      .from('provider_plans')
      .update({ is_active: false })
      .eq('provider_source', 'cheapdatahub')
      .lt('last_synced_at', now)
      .not('provider_plan_id', 'in', `(${seenIds.map(id => `"${id}"`).join(',') || '"__none__"'})`)
      .select('id');

    return new Response(JSON.stringify({
      success: true,
      synced_at: now,
      total: allPlans.length,
      inserted,
      updated,
      disabled: disabled?.length || 0,
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('sync-cheapdatahub-catalog error:', message);
    return new Response(JSON.stringify({ success: false, error: message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
