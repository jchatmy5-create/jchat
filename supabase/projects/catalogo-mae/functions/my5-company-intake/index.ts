import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

const clean = (v: unknown, max: number) =>
  typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, max) : "";

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map(x => x.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { ok: false, error: "Método não permitido." });

  const length = Number(req.headers.get("content-length") || "0");
  if (length > 12000) return json(413, { ok: false, error: "Solicitação muito grande." });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json(400, { ok: false, error: "Dados inválidos." }); }

  if (clean(body.website, 200)) return json(200, { ok: true, message: "Recebemos seu contato." });

  const nome = clean(body.nome, 120);
  const empresa = clean(body.empresa, 160);
  const telefone = clean(body.telefone, 40);
  const email = clean(body.email, 180).toLowerCase();
  const cidade = clean(body.cidade, 100);
  const uf = clean(body.uf, 2).toUpperCase();
  const categoria = clean(body.categoria, 100);
  const modulo = clean(body.modulo_interesse, 80);
  const mensagem = clean(body.mensagem, 2000);
  const origem = clean(body.origem, 40);
  const consentimento = body.consentimento_lgpd === true;

  if (!nome || !empresa || !telefone || !mensagem || !consentimento) {
    return json(400, { ok: false, error: "Preencha nome, empresa, telefone, mensagem e aceite o aviso de privacidade." });
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json(400, { ok: false, error: "E-mail inválido." });
  }
  if (uf && !/^[A-Z]{2}$/.test(uf)) return json(400, { ok: false, error: "UF inválida." });
  if (!["helbert_souza", "my5_brasil", "produtos_servicos"].includes(origem)) {
    return json(400, { ok: false, error: "Origem inválida." });
  }

  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return json(500, { ok: false, error: "Serviço temporariamente indisponível." });

  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "core" }
  });

  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || req.headers.get("x-real-ip")?.trim()
    || "unknown";
  const { data: allowed, error: rateError } = await supabase.rpc(
    "my5_chat_consume_rate_limit",
    { p_key_hash: await hash("company-intake:" + ip), p_limit: 5 }
  );
  if (rateError) return json(503, { ok: false, error: "Não foi possível validar o limite de envios agora." });
  if (allowed !== true) return json(429, { ok: false, error: "Muitos envios em pouco tempo. Aguarde um minuto e tente novamente." });

  const { error } = await supabase.from("my5_chat_leads").insert({
    nome, empresa, telefone, email: email || null, cidade: cidade || null,
    uf: uf || null, categoria: categoria || null,
    assunto: modulo ? "Interesse comercial: " + modulo : "Contato comercial MY5",
    mensagem, consentimento_lgpd: true, consentimento_em: new Date().toISOString(),
    status: "new", origem
  });

  if (error) {
    return json(500, { ok: false, error: "Não foi possível registrar agora. Tente novamente ou fale pelo WhatsApp." });
  }
  return json(201, { ok: true, message: "Contato recebido. A equipe MY5 poderá retornar pelo telefone informado." });
});