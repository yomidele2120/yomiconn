// Verifies an electricity meter OR a cable smartcard/IUC with CheapDataHub (no wallet debit).
// Body (meter):     { disco, meter_no, meter_type }
// Body (smartcard): { type: "cable", plan_id, smartcard_no }
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { cdhDiscoId, cdhRequest } from "../_shared/cheapdatahub.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Authorization required' }, 401);
    const userClient = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: 'Unauthorized' }, 401);

    const body = await req.json().catch(() => ({}));

    // ── Cable smartcard / IUC ──
    if (body.type === 'cable') {
      const card = String(body.smartcard_no ?? '').replace(/\s/g, '');
      const planId = Number(body.plan_id);
      if (!card || !planId) return json({ error: 'Select a plan and enter your smartcard / IUC number' }, 400);
      const { res, data } = await cdhRequest('POST', '/cable/validate/', { plan_id: planId, smart_card_number: card });
      return answer(res.status, data, { smartcard_no: card });
    }

    // ── Electricity meter ──
    const { disco, meter_no, meter_type } = body;
    const discoId = cdhDiscoId(disco);
    const meter = String(meter_no ?? '').replace(/\s/g, '');
    if (!discoId) return json({ error: 'Select a supported electricity company' }, 400);
    if (!meter) return json({ error: 'Enter your meter number' }, 400);
    const type = String(meter_type || 'prepaid').toLowerCase() === 'postpaid' ? 'postpaid' : 'prepaid';

    const { res, data } = await cdhRequest('POST', '/electricity/validate/', {
      disco_id: discoId, meter_type: type, meter_number: meter,
    });
    return answer(res.status, data, { meter_no: meter, meter_type: type, disco });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[VERIFY] error', message);
    return json({ verified: false, unavailable: true, message: 'Verification is temporarily unavailable. Please double-check the number.' });
  }
});

function answer(status: number, data: any, extra: Record<string, unknown>) {
  const ok = status >= 200 && status < 300 && String(data?.status).toLowerCase() === 'true';
  if (ok) {
    return json({
      verified: true,
      customer_name: data?.data?.name || data?.data?.customer_name || 'Verified customer',
      address: data?.data?.address || null,
      ...extra,
    });
  }
  if (status === 400) {
    // Number is wrong → block the purchase
    return json({ error: data?.message || 'Customer details could not be validated. Check the number.' }, 400);
  }
  // 502 / provider outage → let the user continue with a warning (per CheapDataHub docs)
  console.warn('[VERIFY] provider unavailable', status, JSON.stringify(data).slice(0, 200));
  return json({ verified: false, unavailable: true, message: 'Verification is temporarily unavailable. Please double-check the number.', ...extra });
}

function json(body: Record<string, any>, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}
