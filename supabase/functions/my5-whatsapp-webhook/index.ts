import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

async function verifySignature(raw: string, signature: string, secret: string): Promise<boolean> {
  if (!signature.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  const hex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  return safeEqual(hex, signature.slice(7));
}

function extractOriginToken(body: string | null): { token: string | null; cleanBody: string | null } {
  const match = body?.match(/\[MY5_ORIGEM_TOKEN:([0-9a-f]{64})\]/i);
  const cleanBody = body?.replace(/\[MY5_ORIGEM_TOKEN:[^\]]+\]/i, "").trim() || null;
  return { token: match?.[1]?.toLowerCase() ?? null, cleanBody };
}

function requestsHuman(body: string | null): boolean {
  return /\b(atendente|atendimento humano|pessoa real|falar com pessoa|falar com humano|helbert)\b/i.test(body ?? "");
}

function timestamp(value?: string): string | null {
  if (!value) return null;
  const n = Number(value);
  return Number.isFinite(n) ? new Date(n * 1000).toISOString() : null;
}

Deno.serve(async (req: Request) => {
  const verifyToken = Deno.env.get("META_WEBHOOK_VERIFY_TOKEN");
  const appSecret = Deno.env.get("META_APP_SECRET");
  if (!verifyToken || !appSecret) return json({ error: "Webhook secrets are not configured" }, 503);

  const url = new URL(req.url);
  if (req.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (mode === "subscribe" && token && safeEqual(token, verifyToken) && challenge) {
      return new Response(challenge, { status: 200, headers: { "content-type": "text/plain" } });
    }
    return json({ error: "Verification failed" }, 403);
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const raw = await req.text();
  const signature = req.headers.get("x-hub-signature-256") ?? "";
  if (!(await verifySignature(raw, signature, appSecret))) {
    return json({ error: "Invalid webhook signature" }, 401);
  }

  let payload: any;
  try { payload = JSON.parse(raw); } catch { return json({ error: "Invalid JSON" }, 400); }

  const urlEnv = Deno.env.get("SUPABASE_URL");
  const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
  const serviceKey = secretKeys.default;
  if (!urlEnv || !serviceKey) return json({ error: "Supabase service credentials unavailable" }, 503);
  const supabase = createClient(urlEnv, serviceKey, { auth: { persistSession: false } });

  try {
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        if (change.field !== "messages") continue;
        const value = change.value ?? {};
        const profiles = new Map<string, string>();
        for (const c of value.contacts ?? []) {
          if (c.wa_id && c.profile?.name) profiles.set(String(c.wa_id), String(c.profile.name));
        }

        for (const m of value.messages ?? []) {
          const waId = String(m.from ?? "");
          const digits = waId.replace(/\D/g, "");
          if (!digits || digits.length < 8 || digits.length > 15 || !m.id) continue;
          const phone = "+" + digits;
          const eventKey = "message:" + String(m.id);
          const eventInsert = await supabase.schema("whatsapp").from("webhook_events")
            .insert({ event_key: eventKey, event_type: "message", provider_message_id: String(m.id) })
            .select("id").maybeSingle();
          if (eventInsert.error?.code === "23505") {
            // Acknowledge already-processed events. Retry only an event explicitly marked failed.
            const retry = await supabase.schema("whatsapp").from("webhook_events")
              .update({ processing_status: "received", error_code: null, error_message: null, processed_at: null })
              .eq("event_key", eventKey).eq("processing_status", "failed")
              .select("id").maybeSingle();
            if (retry.error) throw retry.error;
            if (!retry.data) continue;
          } else if (eventInsert.error) throw eventInsert.error;

          try {
            const profileName = (profiles.get(waId) ?? "").trim().slice(0, 120) || null;
            let contactResult = await supabase.schema("whatsapp").from("contacts")
              .select("id,display_name,display_name_confirmed,display_name_source")
              .eq("phone_e164", phone).maybeSingle();
            let contact = contactResult.data;
            if (!contact) {
              const created = await supabase.schema("whatsapp").from("contacts").insert({
                phone_e164: phone, wa_id: waId,
                display_name: profileName,
                display_name_confirmed: false,
                display_name_source: profileName ? "whatsapp_profile_unconfirmed" : "unknown"
              }).select("id").single();
              if (created.error) throw created.error;
              contact = { id: created.data.id };
            } else {
              const contactUpdate: Record<string, unknown> = { wa_id: waId };
              // Preserve names confirmed by the customer or an authorized operator.
              // WhatsApp profile names are useful greetings, but are not legal-identity verification.
              if (profileName && !contact.display_name_confirmed) {
                contactUpdate.display_name = profileName;
                contactUpdate.display_name_source = "whatsapp_profile_unconfirmed";
              }
              await supabase.schema("whatsapp").from("contacts").update(contactUpdate)
                .eq("id", contact.id);
            }

            const rawBody = m.text?.body ?? null;
            const tokenInput = extractOriginToken(rawBody);
            if (!tokenInput.token) {
              await supabase.schema("whatsapp").from("webhook_events").update({
                processing_status: "failed", error_code: "origin_missing",
                error_message: "Mensagem sem identificador seguro de origem; atendimento bloqueado."
              }).eq("event_key", eventKey);
              continue;
            }
            const originLookup = await supabase.schema("whatsapp").from("origin_registry")
              .select("project_slug,source_page,establishment_name,expires_at,revoked_at")
              .eq("origin_token", tokenInput.token)
              .eq("is_active", true)
              .is("revoked_at", null)
              .gt("expires_at", new Date().toISOString())
              .maybeSingle();
            if (originLookup.error) throw originLookup.error;
            if (!originLookup.data || originLookup.data.project_slug === "my5-encontro") {
              await supabase.schema("whatsapp").from("webhook_events").update({
                processing_status: "failed", error_code: "origin_unrecognized",
                error_message: "Identificador de origem inválido, inativo ou não autorizado; atendimento bloqueado."
              }).eq("event_key", eventKey);
              continue;
            }
            await supabase.schema("whatsapp").from("origin_registry")
              .update({ last_used_at: new Date().toISOString() })
              .eq("origin_token", tokenInput.token);

            const origin = {
              project: originLookup.data.project_slug,
              page: originLookup.data.source_page,
              establishment: originLookup.data.establishment_name,
              cleanBody: tokenInput.cleanBody
            };
            const humanRequested = requestsHuman(origin.cleanBody);
            let conversation = await supabase.schema("whatsapp").from("conversations")
              .select("id,service_mode,assigned_human").eq("contact_id", contact.id)
              .eq("channel", "whatsapp").eq("project_slug", origin.project).eq("origin_token", tokenInput.token).eq("status", "open")
              .order("updated_at", { ascending: false }).limit(1).maybeSingle();
            if (!conversation.data) {
              conversation = await supabase.schema("whatsapp").from("conversations").insert({
                contact_id: contact.id, channel: "whatsapp", project_slug: origin.project,
                source_page: origin.page, origin_token: tokenInput.token,
                origin_establishment: origin.establishment, service_mode: humanRequested ? "human" : "jchat_ai",
                assigned_human: humanRequested ? "Helbert Souza" : null,
                handoff_reason: humanRequested ? "customer_requested_human" : null,
                routing_status: humanRequested ? "human_pending" : "pending", status: "open"
              }).select("id").single();
              if (conversation.error) throw conversation.error;
            } else if (humanRequested && conversation.data.service_mode !== "human") {
              await supabase.schema("whatsapp").from("conversations").update({
                service_mode: "human", assigned_human: "Helbert Souza",
                handoff_reason: "customer_requested_human", routing_status: "human_pending",
                updated_at: new Date().toISOString()
              }).eq("id", conversation.data.id);
            }

            const body = origin.cleanBody;
            const inserted = await supabase.schema("whatsapp").from("messages").insert({
              conversation_id: conversation.data.id,
              provider_message_id: String(m.id),
              direction: "inbound",
              message_type: String(m.type ?? "unknown"),
              body,
              status: "processing",
              provider_timestamp: timestamp(m.timestamp),
              metadata: { from_wa_id: waId, profile_name_unconfirmed: profiles.get(waId) ?? null,
                origin_project: origin.project, source_page: origin.page,
                origin_establishment: origin.establishment, origin_validated: true,
                human_requested: humanRequested }
            });
            if (inserted.error && inserted.error.code !== "23505") throw inserted.error;
            // Finalize the inbound message lifecycle after persistence; duplicate IDs remain idempotent.
            const finalized = await supabase.schema("whatsapp").from("messages")
              .update({ status: "processed", updated_at: new Date().toISOString() })
              .eq("provider_message_id", String(m.id));
            if (finalized.error) throw finalized.error;
            await supabase.schema("whatsapp").from("webhook_events")
              .update({ processing_status: "processed", processed_at: new Date().toISOString() })
              .eq("event_key", eventKey);
          } catch (err) {
            await supabase.schema("whatsapp").from("webhook_events").update({
              processing_status: "failed",
              error_message: String(err).slice(0, 1000)
            }).eq("event_key", eventKey);
            throw err;
          }
        }

        for (const s of value.statuses ?? []) {
          const providerId = String(s.id ?? "");
          const state = String(s.status ?? "");
          if (!providerId || !["sent", "delivered", "read", "failed"].includes(state)) continue;
          const eventKey = ["status", providerId, state, String(s.timestamp ?? ""), String(s.errors?.[0]?.code ?? "")].join(":");
          const ev = await supabase.schema("whatsapp").from("delivery_events").insert({
            event_key: eventKey, provider_message_id: providerId, status: state,
            error_code: s.errors?.[0]?.code ? String(s.errors[0].code) : null,
            error_message: s.errors?.[0]?.title ? String(s.errors[0].title) : null,
            occurred_at: timestamp(s.timestamp)
          });
          if (ev.error?.code !== "23505" && ev.error) throw ev.error;
          await supabase.schema("whatsapp").from("messages").update({
            status: state,
            last_error_code: s.errors?.[0]?.code ? String(s.errors[0].code) : null,
            last_error_message: s.errors?.[0]?.title ? String(s.errors[0].title) : null,
            updated_at: new Date().toISOString()
          }).eq("provider_message_id", providerId);
          await supabase.schema("whatsapp").from("outbound_queue").update({
            status: state, updated_at: new Date().toISOString()
          }).eq("provider_message_id", providerId);
        }
      }
    }
    return json({ received: true });
  } catch (err) {
    console.error("WhatsApp webhook processing error", err);
    return json({ received: false, error: "Processing failed; inspect server logs" }, 500);
  }
});