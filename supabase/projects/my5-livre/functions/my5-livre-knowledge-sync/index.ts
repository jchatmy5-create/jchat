import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const CATALOG_PROJECT_ID = "qnqegnvlrgxaiwplgphl";
const ALLOWED_SLUGS = new Set([
  "atendimento-privacidade",
  "arquitetura-inteligencia-compartilhada-my5-2026-11-19",
  "canal-my5-brasil",
  "canal-perfil-helbert-souza",
  "canal-reclame-my5",
  "chat-central-my5",
]);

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

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((x) => x.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json(405, { ok: false, error: "method_not_allowed" });

  const token = Deno.env.get("MY5_LIVRE_KNOWLEDGE_TOKEN") ?? "";
  const supplied = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(.+)$/i)?.[1] ?? "";
  if (token.length < 32 || !constantTimeEqual(supplied, token)) {
    return json(401, { ok: false, error: "unauthorized" });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const catalogEndpoint = Deno.env.get("MY5_CATALOG_KNOWLEDGE_URL") ?? "";
  if (!supabaseUrl || !serviceKey || !catalogEndpoint.startsWith("https://")) {
    return json(503, { ok: false, error: "integration_not_configured" });
  }

  try {
    const catalogResponse = await fetch(catalogEndpoint, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(12000),
    });
    if (!catalogResponse.ok) return json(502, { ok: false, error: "catalog_request_failed", upstream_status: catalogResponse.status });

    const payload = await catalogResponse.json();
    if (payload?.ok !== true || payload?.source_project !== CATALOG_PROJECT_ID ||
        payload?.destination_project !== "pyyofmhukiwcgcyxwhgq" ||
        payload?.direction !== "CATALOGO_MAE_TO_MY5_LIVRE" ||
        !Array.isArray(payload.documents) || payload.documents.length > 20) {
      return json(502, { ok: false, error: "invalid_catalog_contract" });
    }

    const accepted = payload.documents.filter((doc: any) =>
      doc && ALLOWED_SLUGS.has(doc.slug) &&
      doc.source_project === CATALOG_PROJECT_ID &&
      doc.verified === true && doc.published === true &&
      typeof doc.title === "string" && doc.title.length > 0 && doc.title.length <= 240 &&
      typeof doc.content === "string" && doc.content.length > 0 && doc.content.length <= 30000 &&
      typeof doc.category === "string" && doc.category.length <= 80
    );

    if (accepted.length === 0) return json(200, { ok: true, imported: 0, updated: 0, skipped: 0, reason: "no_approved_documents" });

    const slugs = accepted.map((doc: any) => doc.slug);
    const existingUrl = new URL(`${supabaseUrl}/rest/v1/knowledge`);
    existingUrl.searchParams.set("select", "slug,source_project");
    existingUrl.searchParams.set("slug", `in.(${slugs.join(",")})`);
    const existingResponse = await fetch(existingUrl, {
      headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, "accept-profile": "jchat" },
      signal: AbortSignal.timeout(10000),
    });
    if (!existingResponse.ok) return json(502, { ok: false, error: "local_collision_check_failed" });
    const existing = await existingResponse.json();
    const bySlug = new Map((Array.isArray(existing) ? existing : []).map((row: any) => [row.slug, row.source_project]));
    const collisions = slugs.filter((slug: string) => bySlug.has(slug) && bySlug.get(slug) !== CATALOG_PROJECT_ID);
    const safe = accepted.filter((doc: any) => !collisions.includes(doc.slug));

    const records = await Promise.all(safe.map(async (doc: any) => ({
      slug: doc.slug,
      title: doc.title,
      category: doc.category,
      content: doc.content,
      source_label: doc.source_label ?? "Conhecimento institucional verificado do Catálogo Mãe",
      source_project: CATALOG_PROJECT_ID,
      source_verified: true,
      source_published: true,
      source_updated_at: doc.source_updated_at ?? null,
      content_hash: await sha256([doc.slug, doc.title, doc.category, doc.content].join("\n")),
      imported_at: new Date().toISOString(),
      active: true,
    })));

    let imported = 0;
    let updated = 0;
    if (records.length) {
      const writeUrl = new URL(`${supabaseUrl}/rest/v1/knowledge`);
      writeUrl.searchParams.set("on_conflict", "slug");
      const writeResponse = await fetch(writeUrl, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          authorization: `Bearer ${serviceKey}`,
          "content-type": "application/json",
          "content-profile": "jchat",
          prefer: "resolution=merge-duplicates,return=representation",
        },
        body: JSON.stringify(records),
        signal: AbortSignal.timeout(12000),
      });
      if (!writeResponse.ok) return json(502, { ok: false, error: "local_knowledge_write_failed" });
      const saved = await writeResponse.json();
      const previouslyCatalogOwned = records.filter((row: any) => bySlug.get(row.slug) === CATALOG_PROJECT_ID).length;
      updated = previouslyCatalogOwned;
      imported = Array.isArray(saved) ? Math.max(0, saved.length - previouslyCatalogOwned) : 0;
    }

    return json(200, {
      ok: true,
      source_project: CATALOG_PROJECT_ID,
      destination_project: "pyyofmhukiwcgcyxwhgq",
      direction: "CATALOGO_MAE_TO_MY5_LIVRE",
      read_only_at_source: true,
      imported,
      updated,
      skipped_collisions: collisions.length,
      collision_slugs: collisions,
      processed: safe.length,
    });
  } catch {
    return json(504, { ok: false, error: "sync_timeout_or_network_error" });
  }
});
