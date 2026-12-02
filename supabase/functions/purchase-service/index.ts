// All VTU purchases (airtime, data, electricity, cable) go through CheapDataHub.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { processPurchase, type ServiceType } from "../_shared/cheapdatahub.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

const SERVICES: ServiceType[] = ['airtime', 'data', 'electricity', 'cable'];

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Authorization required' }, 401);

    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const userClient = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: authError } = await userClient.auth.getUser();
    if (authError || !user) return json({ error: 'Unauthorized' }, 401);

    const body = await req.json().catch(() => ({}));
    // provider_source from older app versions is ignored: CheapDataHub is the only provider.
    const { service_type, amount, idempotency_key, provider_source: _ignored, ...params } = body;

    if (!SERVICES.includes(service_type)) return json({ error: 'Invalid service type' }, 400);

    // Fraud check (also blocks frozen accounts)
    const { data: fraud } = await admin.rpc('check_fraud', { p_user_id: user.id });
    if (fraud?.blocked) return json({ error: fraud.reason || 'Account blocked' }, 403);

    // Rate limit: 5 purchases / minute
    const { data: allowed } = await admin.rpc('check_rate_limit', {
      p_user_id: user.id, p_action: 'purchase', p_max_count: 5, p_window_seconds: 60,
    });
    if (!allowed) return json({ error: 'Too many purchases. Please wait a minute and try again.' }, 429);

    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
    const reference = idempotency_key ? String(idempotency_key).slice(0, 64) : `YOMI-${dateStr}-${rand}`;

    console.log(`[PURCHASE] user=${user.id} type=${service_type} ref=${reference}`);
    const outcome = await processPurchase(admin, {
      userId: user.id,
      serviceType: service_type,
      params,
      clientAmount: Number(amount),
      reference,
      channel: 'app',
    });
    return json(outcome.body, outcome.status);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[PURCHASE] Error: ${message}`);
    return json({ error: 'Something went wrong. You were not charged. Please try again.' }, 500);
  }
});

function json(body: Record<string, any>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
