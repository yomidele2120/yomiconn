import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { paystack, PaystackError } from "../_shared/paystack.ts";

// Verified slugs from GET /dedicated_account/available_providers
const PREFERRED_BANKS = ["titan-paystack", "wema-bank"];

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

interface Customer { customer_code: string; id: number | string }
interface DedicatedAccount {
  id: number | string;
  account_number: string;
  account_name: string;
  currency?: string;
  active?: boolean;
  assigned?: boolean;
  bank: { name: string; slug?: string };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Unauthorized" }, 401);

    const userClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) return json({ error: "Unauthorized" }, 401);

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    // Idempotency: already provisioned?
    const { data: existing } = await admin
      .from("virtual_accounts").select("*").eq("user_id", user.id).maybeSingle();
    if (existing?.account_number) return json({ status: "success", data: existing });

    const { data: profile } = await admin
      .from("profiles").select("full_name, phone, email").eq("user_id", user.id).maybeSingle();

    const fullName = String(profile?.full_name || user.email?.split("@")[0] || "Yomiconnect User").trim();
    const parts = fullName.split(/\s+/);
    const firstName = parts[0] || "Yomiconnect";
    const lastName = parts.slice(1).join(" ") || "User";
    const email = profile?.email || user.email;
    const rawPhone = String(profile?.phone || user.user_metadata?.phone || "").replace(/\s+/g, "");
    if (!rawPhone || rawPhone.length < 10) {
      return json({
        error: "Paystack requires a phone number for virtual accounts. Please add your phone number in Profile, then try again.",
      }, 400);
    }
    const phone = rawPhone;
    if (!email) return json({ error: "An email address is required to create a virtual account" }, 400);

    // 1. Reuse stored customer code, else find/create the Paystack customer
    let customerCode: string | null = existing?.customer_code ?? null;
    let customerId: string | null = existing?.customer_id ?? null;

    if (!customerCode) {
      const fetched = await paystack<Customer>(`/customer/${encodeURIComponent(email)}`);
      if (fetched.ok && fetched.data?.customer_code) {
        customerCode = fetched.data.customer_code;
        customerId = String(fetched.data.id);
      } else {
        const created = await paystack<Customer>("/customer", {
          method: "POST",
          body: { email, first_name: firstName, last_name: lastName, phone },
        });
        if (!created.ok || !created.data?.customer_code) {
          console.error("paystack customer creation failed", created.status, created.message);
          return json({ error: `Paystack customer creation failed: ${created.message}` }, 400);
        }
        customerCode = created.data.customer_code;
        customerId = String(created.data.id);
      }
    }

    // Make sure Paystack has the customer's name + phone (required for DVA)
    await paystack(`/customer/${encodeURIComponent(customerCode!)}`, {
      method: "PUT",
      body: { first_name: firstName, last_name: lastName, phone },
    });


    // 2. If Paystack already holds a DVA for this customer, adopt it (no duplicates)
    let account: DedicatedAccount | null = null;
    const listed = await paystack<DedicatedAccount[]>(
      `/dedicated_account?customer=${encodeURIComponent(customerId ?? "")}`,
    );
    if (listed.ok && Array.isArray(listed.data) && listed.data.length > 0) {
      account = listed.data.find((a) => a?.account_number) ?? null;
    }

    // 3. Create the Dedicated NUBAN
    let lastMessage = "";
    if (!account) {
      for (const bank of PREFERRED_BANKS) {
        const res = await paystack<DedicatedAccount>("/dedicated_account", {
          method: "POST",
          body: { customer: customerCode, preferred_bank: bank },
        });
        if (res.ok && res.data?.account_number) { account = res.data; break; }
        lastMessage = res.message;
        console.warn("dedicated_account failed", bank, res.status, res.message);
      }
    }

    // 4. Fallback: assign flow (async — Paystack completes it via webhook)
    if (!account) {
      for (const bank of PREFERRED_BANKS) {
        const res = await paystack<DedicatedAccount>("/dedicated_account/assign", {
          method: "POST",
          body: {
            email, first_name: firstName, last_name: lastName, phone,
            country: "NG", preferred_bank: bank,
          },
        });
        if (res.ok) {
          if (res.data?.account_number) { account = res.data; break; }
          // Accepted but pending assignment
          await admin.from("virtual_accounts").upsert({
            user_id: user.id, customer_code: customerCode, customer_id: customerId,
            account_number: "", account_name: `Yomi Connect - ${fullName}`,
            bank_name: bank === "titan-paystack" ? "Paystack-Titan" : "Wema Bank",
            assigned_bank: bank, status: "pending", provider: "paystack", metadata: {},
          }, { onConflict: "user_id" });
          return json({
            status: "pending",
            message: "Your virtual account is being created. Refresh in a moment.",
          });
        }
        lastMessage = res.message;
        console.warn("dedicated_account/assign failed", bank, res.status, res.message);
      }
    }

    if (!account) {
      if (/not.*(available|enabled)|permission|activate/i.test(lastMessage)) {
        return json({
          status: "unavailable", available: false,
          message: "Dedicated virtual accounts are not enabled on this Paystack business yet.",
        });
      }
      return json({ error: lastMessage || "Dedicated NUBAN creation failed. Please try again." }, 400);
    }

    const { data: saved, error: saveErr } = await admin.from("virtual_accounts").upsert({
      user_id: user.id,
      customer_code: customerCode,
      customer_id: customerId,
      dedicated_account_id: String(account.id),
      account_number: account.account_number,
      account_name: account.account_name,
      bank_name: account.bank?.name || "Paystack Partner Bank",
      assigned_bank: account.bank?.slug || null,
      status: account.active === false ? "inactive" : "active",
      provider: "paystack",
      metadata: account as unknown as Record<string, unknown>,
    }, { onConflict: "user_id" }).select().single();

    if (saveErr) {
      console.error("save virtual account failed", saveErr);
      return json({ error: "Account created but could not be saved. Please refresh." }, 500);
    }

    return json({ status: "success", data: saved });
  } catch (e) {
    const status = e instanceof PaystackError ? e.status : 500;
    console.error("paystack-create-va error", e);
    return json({ error: (e as Error).message }, status);
  }
});
