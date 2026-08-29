import { createClient } from "npm:@supabase/supabase-js@2";
import { verifyPaystackSignature, paystack } from "../_shared/paystack.ts";

type Json = Record<string, any>;

Deno.serve(async (req) => {
  const raw = await req.text();
  const signature = req.headers.get("x-paystack-signature");

  if (!(await verifyPaystackSignature(raw, signature))) {
    console.error("paystack-webhook: invalid signature");
    return new Response("Invalid signature", { status: 401 });
  }

  let event: Json;
  try { event = JSON.parse(raw); } catch { return new Response("Invalid JSON", { status: 400 }); }

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const type: string = event?.event || "unknown";
  const data: Json = event?.data || {};
  const reference: string = data?.reference || String(data?.id || `ps-${Date.now()}`);
  const eventKey = `${type}:${data?.id ?? reference}`;

  // Idempotency guard — unique event_key means a replay is a no-op
  const { error: dupErr } = await admin.from("paystack_webhook_events").insert({
    event: type, event_key: eventKey, reference, payload: event,
  });
  if (dupErr) {
    console.log("paystack-webhook: duplicate/ignored event", eventKey, dupErr.message);
    return new Response("OK", { status: 200 });
  }

  const markProcessed = async (error?: string) => {
    await admin.from("paystack_webhook_events")
      .update({ processed: !error, error: error ?? null }).eq("event_key", eventKey);
  };

  try {
    if (type === "charge.success") {
      // Verify with Paystack before crediting anything
      const verify = await paystack<Json>(`/transaction/verify/${encodeURIComponent(reference)}`);
      if (!verify.ok || verify.data?.status !== "success") {
        await markProcessed("verification failed");
        return new Response("Verification failed", { status: 200 });
      }
      const verified = verify.data as Json;
      const channel: string = verified.channel || data.channel || "";
      const paidAt: string | null = verified.paid_at || verified.paidAt || null;

      // Resolve a dedicated virtual account owner (bank transfer funding)
      const receiverAccount = verified?.metadata?.receiver_account_number
        || verified?.authorization?.receiver_bank_account_number
        || data?.authorization?.receiver_bank_account_number;
      const customerCode = verified?.customer?.customer_code || data?.customer?.customer_code;

      let vaUserId: string | null = null;
      if (customerCode) {
        const { data: va } = await admin.from("virtual_accounts")
          .select("user_id").eq("customer_code", customerCode).maybeSingle();
        vaUserId = va?.user_id ?? null;
      }
      if (!vaUserId && receiverAccount) {
        const { data: va } = await admin.from("virtual_accounts")
          .select("user_id").eq("account_number", String(receiverAccount)).maybeSingle();
        vaUserId = va?.user_id ?? null;
      }

      // Existing checkout session (hosted Paystack page) for this reference?
      const { data: session } = await admin.from("payment_sessions")
        .select("*").eq("reference", reference).maybeSingle();

      if (!session && vaUserId) {
        const amount = Number(verified.amount || 0) / 100;
        if (!amount) {
          await markProcessed("zero amount");
          return new Response("OK", { status: 200 });
        }

        const { data: credit, error: cErr } = await admin.rpc("credit_wallet_safe", {
          p_user_id: vaUserId, p_amount: amount, p_reference: reference,
        });
        if (cErr) throw cErr;

        await admin.from("funding_logs").upsert({
          user_id: vaUserId, amount, reference,
          transaction_id: String(verified.id ?? ""),
          payment_channel: channel || "dedicated_nuban",
          bank: verified?.authorization?.sender_bank || verified?.authorization?.bank || null,
          status: "success", paid_at: paidAt, metadata: verified,
        }, { onConflict: "reference" });

        console.log("VA deposit credited", reference, amount, (credit as Json)?.status);
        await markProcessed();
        return new Response("OK", { status: 200 });
      }

      if (!session) {
        console.warn("charge.success unmatched", { channel, customerCode, receiverAccount });
        await markProcessed("no payment session or virtual account match");
        return new Response("OK", { status: 200 });
      }

      if (session.status === "completed") {
        await markProcessed();
        return new Response("OK", { status: 200 });
      }

      const creditAmount = Number(session.amount);
      await admin.rpc("credit_wallet_safe", {
        p_user_id: session.user_id, p_amount: creditAmount, p_reference: reference,
      });
      await admin.from("payment_sessions").update({ status: "completed" }).eq("id", session.id);
      await admin.from("funding_logs").upsert({
        user_id: session.user_id, amount: creditAmount, reference,
        transaction_id: String(verified.id ?? ""), payment_channel: channel || "checkout",
        bank: verified?.authorization?.bank || null, status: "success", paid_at: paidAt, metadata: verified,
      }, { onConflict: "reference" });

      console.log("Checkout funding credited", reference, creditAmount);
      await markProcessed();
      return new Response("OK", { status: 200 });
    }

    if (type === "dedicatedaccount.assign.success" || type === "dedicatedaccount.assign.failed") {
      const customerCode = data?.customer?.customer_code;
      const account = data?.dedicated_account;
      if (type === "dedicatedaccount.assign.success" && customerCode && account?.account_number) {
        await admin.from("virtual_accounts").update({
          account_number: account.account_number,
          account_name: account.account_name,
          bank_name: account.bank?.name || "Paystack Partner Bank",
          dedicated_account_id: String(account.id ?? ""),
          status: "active", metadata: account,
        }).eq("customer_code", customerCode);
      }
      await markProcessed();
      return new Response("OK", { status: 200 });
    }

    if (type.startsWith("transfer.")) {
      const { data: transfer } = await admin.from("transfers")
        .select("*").eq("reference", reference).maybeSingle();
      if (!transfer) {
        await markProcessed("transfer not found");
        return new Response("OK", { status: 200 });
      }

      if (type === "transfer.success") {
        await admin.from("transfers").update({
          status: "success", provider_response: data,
        }).eq("id", transfer.id);
      } else if (type === "transfer.failed" || type === "transfer.reversed") {
        const reasonText = data?.reason || data?.message || "Transfer was not completed";
        await admin.rpc("reverse_transfer", { p_reference: reference, p_reason: reasonText });
        await admin.from("transfers").update({ provider_response: data }).eq("id", transfer.id);
      }
      await markProcessed();
      return new Response("OK", { status: 200 });
    }

    await markProcessed();
    return new Response("OK", { status: 200 });
  } catch (e) {
    console.error("paystack-webhook error", type, e);
    await markProcessed((e as Error).message);
    return new Response("Server error", { status: 500 });
  }
});
