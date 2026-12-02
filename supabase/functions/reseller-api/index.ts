import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { processPurchase, type ServiceType } from "../_shared/cheapdatahub.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version, x-api-key',
};

function json(body: Record<string, any>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const apiKey = req.headers.get('x-api-key');
    if (!apiKey) {
      return json({ error: 'Missing X-API-Key header' }, 401);
    }

    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    );

    // Validate API key
    const { data: validation, error: valError } = await supabaseAdmin.rpc('validate_api_key', { p_api_key: apiKey });
    if (valError || !validation?.valid) {
      return json({ error: validation?.error || 'Invalid API key' }, 401);
    }

    const { partner_name, permissions, owner_id } = validation;

    const body = await req.json();
    const { action } = body;

    if (!action) {
      return json({ error: 'Missing action field' }, 400);
    }

    // Check balance action
    if (action === 'check_balance') {
      const { data: wallet } = await supabaseAdmin
        .from('wallets').select('balance').eq('user_id', owner_id).single();
      return json({ success: true, balance: wallet?.balance || 0, partner: partner_name });
    }

    // Map actions to service types
    const actionMap: Record<string, string> = {
      buy_airtime: 'airtime',
      buy_data: 'data',
      buy_cable: 'cable',
      buy_electricity: 'electricity',
    };

    const serviceType = actionMap[action];
    if (!serviceType) {
      return json({ error: `Unknown action: ${action}. Valid actions: ${Object.keys(actionMap).join(', ')}, check_balance` }, 400);
    }

    // Check permission
    if (!permissions.includes(serviceType)) {
      return json({ error: `This API key does not have permission for ${serviceType}` }, 403);
    }

    // Required fields per service (prices for data/cable come from our catalog, never the caller)
    const required: Record<string, string[]> = {
      airtime: ['phone_number', 'network_id', 'amount'],
      data: ['phone_number', 'plan_id'],
      cable: ['smartcard_no', 'plan_id'],
      electricity: ['meter_no', 'disco', 'amount'],
    };
    const missing = required[serviceType].filter((f) => body[f] === undefined || body[f] === null || body[f] === '');
    if (missing.length) {
      return json({ error: `Required: ${required[serviceType].join(', ')}${serviceType === 'electricity' ? ', meter_type (prepaid/postpaid)' : ''}` }, 400);
    }

    const { data: fraudResult } = await supabaseAdmin.rpc('check_fraud', { p_user_id: owner_id });
    if (fraudResult?.blocked) {
      return json({ error: 'Account blocked: ' + (fraudResult.reason || '') }, 403);
    }

    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
    const reference = body.request_id ? `YKAPI-${String(body.request_id).slice(0, 48)}` : `YKAPI-${dateStr}-${rand}`;

    const outcome = await processPurchase(supabaseAdmin, {
      userId: owner_id,
      serviceType: serviceType as ServiceType,
      params: {
        provider_id: body.network_id,
        phone_number: body.phone_number,
        provider_plan_id: body.plan_id,
        smartcard_no: body.smartcard_no,
        meter_no: body.meter_no,
        disco: body.disco,
        meter_type: body.meter_type || 'prepaid',
      },
      clientAmount: Number(body.amount || 0),
      reference,
      channel: `reseller_api:${partner_name}`,
    });

    const { data: _d, ...publicBody } = outcome.body; // don't leak raw upstream response to partners
    return json(outcome.status < 300 ? { ...publicBody, message: publicBody.pending ? 'Processing' : `${serviceType} purchase successful` } : publicBody, outcome.status);

  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[RESELLER-API] Error: ${message}`);
    return json({ error: message }, 400);
  }
});
