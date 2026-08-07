import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { paystack, PaystackError } from "../_shared/paystack.ts";

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const res = await paystack<Array<{ name: string; code: string; id: number }>>(
      "/bank?currency=NGN&perPage=100",
    );
    if (!res.ok || !res.data) return json({ error: res.message || "Failed to load banks" }, 400);
    const banks = res.data
      .map((b) => ({ id: b.id, name: b.name, code: b.code }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return json({ status: "success", data: banks });
  } catch (e) {
    return json({ error: (e as Error).message }, e instanceof PaystackError ? e.status : 500);
  }
});
