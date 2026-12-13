import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const CATALOG_PROJECT_ID = "qnqegnvlrgxaiwplgphl";
const ALLOWED_SLUGS = [
  "atendimento-privacidade",
  "arquitetura-inteligencia-compartilhada-my5-2026-11-19",
  "canal-my5-brasil",
  "canal-perfil-helbert-souza",
  "canal-reclame-my5",
  "chat-central-my5",
] as const;

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  const length = Math.max(x.length, y.length);
  for (let i = 0; i < length; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "GET") return json(405, { ok: false, error: "method_not_allowed" });

  const expectedToken = Deno.env.get("MY5_LIVRE_KNOWLEDGE_TOKEN") ?? "";
  const authorization = req.headers.get("authorization") ?? "";
  const suppliedToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1] ?? "";
  if (expectedToken.length < 32 || !constantTimeEqual(suppliedToken, expectedToken)) {
    return json(401, { ok: false, error: "unauthorized" });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceKey) return json(503, { ok: false, error: "catalog_unavailable" });

  const query = new URLSearchParams({
    select: "slug,title,category,content,source_label,source_url,updated_at,verified,published",
    slug: `in.(${ALLOWED_SLUGS.join(",")})`,
    verified: "eq.true",
    published: "eq.true",
    order: "slug.asc",
    limit: "20",
  });

  try {
    const response = await fetch(`${supabaseUrl}/rest/v1/my5_chat_knowledge?${query}`, {
      method: "GET",
      headers: {
        apikey: serviceKey,
        authorization: `Bearer ${serviceKey}`,
        "accept-profile": "core",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return json(502, { ok: false, error: "knowledge_read_failed" });
    const rows = await response.json();
    if (!Array.isArray(rows)) return json(502, { ok: false, error: "invalid_catalog_response" });

    const documents = rows.filter((row: any) =>
      ALLOWED_SLUGS.includes(row.slug) &&
      row.verified === true &&
      row.published === true &&
      typeof row.title === "string" &&
      typeof row.content === "string" &&
      row.content.length > 0
    ).map((row: any) => ({
      slug: row.slug,
      title: row.title,
      category: row.category,
      content: row.content,
      source_label: row.source_label,
      source_url: row.source_url,
      source_updated_at: row.updated_at,
      verified: true,
      published: true,
      source_project: CATALOG_PROJECT_ID,
    }));

    return json(200, {
      ok: true,
      contract_version: "1.0",
      source_project: CATALOG_PROJECT_ID,
      destination_project: "pyyofmhukiwcgcyxwhgq",
      direction: "CATALOGO_MAE_TO_MY5_LIVRE",
      read_only: true,
      count: documents.length,
      documents,
    });
  } catch {
    return json(504, { ok: false, error: "catalog_timeout" });
  }
});
