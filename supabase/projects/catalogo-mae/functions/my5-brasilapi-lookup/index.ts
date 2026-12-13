import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

const respond = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map(x => x.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return respond(405, { ok: false, error: "Use POST." });

  const length = Number(req.headers.get("content-length") || "0");
  if (length > 2000) return respond(413, { ok: false, error: "Solicitação muito grande." });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return respond(400, { ok: false, error: "JSON inválido." });
  }

  const tipo = typeof body.tipo === "string" ? body.tipo.trim().toLowerCase() : "";
  const valor = typeof body.valor === "string" ? body.valor.toUpperCase().replace(/[^0-9A-Z]/g, "") : "";

  let endpoint = "";
  if (tipo === "cep") {
    if (!/^\d{8}$/.test(valor)) return respond(400, { ok: false, error: "CEP deve conter 8 números." });
    endpoint = `https://brasilapi.com.br/api/cep/v1/${valor}`;
  } else if (tipo === "cnpj") {
    if (!/^[0-9A-Z]{12}[0-9]{2}$/.test(valor)) {
      return respond(400, { ok: false, error: "CNPJ deve conter 14 caracteres válidos." });
    }
    endpoint = `https://brasilapi.com.br/api/cnpj/v1/${valor}`;
  } else {
    return respond(400, { ok: false, error: "Tipo deve ser cep ou cnpj." });
  }

  const url = Deno.env.get("SUPABASE_URL");
  const anon = Deno.env.get("SUPABASE_ANON_KEY");
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const auth = req.headers.get("Authorization") || "";
  if (!url || !anon || !service || !auth.startsWith("Bearer ")) {
    return respond(401, { ok: false, error: "Autenticação obrigatória." });
  }

  const userClient = createClient(url, anon, {
    global: { headers: { Authorization: auth } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: userError } = await userClient.auth.getUser();
  if (userError || !userData.user) return respond(401, { ok: false, error: "Sessão inválida." });

  const adminClient = createClient(url, service, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "core" },
  });
  const { data: allowed, error: rateError } = await adminClient.rpc(
    "my5_chat_consume_rate_limit",
    { p_key_hash: await sha256("brasilapi-lookup:" + userData.user.id), p_limit: 20 },
  );
  if (rateError) return respond(503, { ok: false, error: "Não foi possível validar o limite de consultas." });
  if (allowed !== true) return respond(429, { ok: false, error: "Limite de 20 consultas por minuto atingido. Aguarde e tente novamente." });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const upstream = await fetch(endpoint, {
      method: "GET",
      headers: { "Accept": "application/json", "User-Agent": "MY5-Periferias/1.0" },
      signal: controller.signal,
    });
    const raw = await upstream.text();
    if (raw.length > 100000) return respond(502, { ok: false, error: "Resposta externa excedeu o limite." });

    let data: Record<string, unknown>;
    try { data = JSON.parse(raw); } catch {
      return respond(502, { ok: false, error: "A fonte externa retornou dados inválidos." });
    }

    if (!upstream.ok) {
      const status = upstream.status === 404 ? 404 : upstream.status === 400 ? 400 : 503;
      return respond(status, {
        ok: false,
        error: status === 404 ? "Cadastro não encontrado." : "Consulta indisponível no momento.",
        fonte: "BrasilAPI",
      });
    }

    if (tipo === "cep") {
      return respond(200, {
        ok: true, tipo, fonte: "BrasilAPI",
        dados: {
          cep: data.cep ?? null, rua: data.street ?? null,
          bairro: data.neighborhood ?? null, cidade: data.city ?? null,
          uf: data.state ?? null, servico: data.service ?? null,
        },
        aviso: "Confirme o endereço com o responsável antes de publicar.",
      });
    }

    return respond(200, {
      ok: true, tipo, fonte: "BrasilAPI",
      dados: {
        cnpj: data.cnpj ?? valor,
        razao_social: data.razao_social ?? null,
        nome_fantasia: data.nome_fantasia ?? null,
        situacao_cadastral: data.descricao_situacao_cadastral ?? data.situacao_cadastral ?? null,
        cnae_principal: data.cnae_fiscal_descricao ?? null,
        logradouro: data.logradouro ?? null,
        numero: data.numero ?? null,
        complemento: data.complemento ?? null,
        bairro: data.bairro ?? null,
        municipio: data.municipio ?? null,
        uf: data.uf ?? null,
        cep: data.cep ?? null,
      },
      aviso: "Dados cadastrais são referência; confirme com o responsável antes de publicar.",
    });
  } catch (error) {
    const aborted = error instanceof DOMException && error.name === "AbortError";
    return respond(503, {
      ok: false,
      error: aborted ? "A consulta excedeu o tempo limite." : "Não foi possível consultar a fonte externa.",
    });
  } finally {
    clearTimeout(timeout);
  }
});