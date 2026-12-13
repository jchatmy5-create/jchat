import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const allowedClassifications = new Set(["PUBLIC", "INTERNAL", "CONFIDENTIAL", "SENSITIVE"]);
const allowedEvidence = new Set(["DECLARED", "OBSERVED", "CONFIRMED", "HYPOTHESIS"]);
const allowedStatuses = new Set(["PENDING", "VALIDATED", "QUARANTINED", "PROCESSING", "PROCESSED", "FAILED"]);
const required = [
  "contract_version", "project_id", "source_system", "event_id", "event_type",
  "data_classification", "evidence_type", "schema_version", "payload",
];

function response(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// Supabase gateway validates the JWT because verify_jwt is enabled.
// This endpoint additionally accepts only backend service-role tokens, never user JWTs.
function hasServiceRole(jwt: string): boolean {
  try {
    const parts = jwt.split(".");
    if (parts.length !== 3) return false;
    const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
    return payload.role === "service_role";
  } catch {
    return false;
  }
}

function isString(v: unknown, max = 200): v is string {
  return typeof v === "string" && v.trim().length > 0 && v.length <= max;
}
function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function validDate(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === "string" && !Number.isNaN(Date.parse(v)));
}


function validateAgainstSchema(value: unknown, schema: unknown, path = "$", depth = 0): string[] {
  if (!isObject(schema)) return [`${path}:schema_definition_must_be_object`];
  if (depth > 20) return [`${path}:schema_depth_exceeded`];
  const errors: string[] = [];
  const expected = schema.type;
  const actualType = Array.isArray(value) ? "array" :
    value === null ? "null" :
    typeof value === "number" && Number.isInteger(value) ? "integer" :
    typeof value;
  const matchesType = (type: unknown): boolean => {
    if (typeof type !== "string") return true;
    if (type === "number") return typeof value === "number" && Number.isFinite(value);
    if (type === "integer") return typeof value === "number" && Number.isInteger(value);
    return type === actualType;
  };
  if (typeof expected === "string" && !matchesType(expected)) {
    return [`${path}:expected_${expected}`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item: unknown) => JSON.stringify(item) === JSON.stringify(value))) {
    errors.push(`${path}:value_not_in_enum`);
  }
  if (typeof value === "string") {
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push(`${path}:max_length_exceeded`);
    if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(`${path}:min_length_not_met`);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(`${path}:below_minimum`);
    if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(`${path}:above_maximum`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) errors.push(`${path}:max_items_exceeded`);
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(`${path}:min_items_not_met`);
    if (schema.items !== undefined) value.slice(0, 1000).forEach((item, index) => {
      errors.push(...validateAgainstSchema(item, schema.items, `${path}[${index}]`, depth + 1));
    });
  }
  if (isObject(value)) {
    const props = isObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && !(key in value)) errors.push(`${path}.${key}:required`);
      }
    }
    if (typeof schema.maxProperties === "number" && Object.keys(value).length > schema.maxProperties) errors.push(`${path}:max_properties_exceeded`);
    for (const [key, child] of Object.entries(value)) {
      if (key in props) {
        errors.push(...validateAgainstSchema(child, props[key], `${path}.${key}`, depth + 1));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}:additional_property_not_allowed`);
      }
    }
  }
  return errors.slice(0, 50);
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return response(405, { error: "method_not_allowed" });

  const auth = req.headers.get("authorization") ?? "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match || !hasServiceRole(match[1])) {
    return response(403, { error: "backend_service_role_required" });
  }

  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (contentLength > 256_000) return response(413, { error: "payload_too_large" });

  let body: unknown;
  try {
    const raw = await req.text();
    if (raw.length > 256_000) return response(413, { error: "payload_too_large" });
    body = JSON.parse(raw);
  } catch {
    return response(400, { error: "invalid_json" });
  }
  if (!isObject(body)) return response(400, { error: "body_must_be_object" });

  const missing = required.filter((k) => !(k in body));
  if (missing.length) return response(422, { error: "missing_fields", fields: missing });

  for (const key of ["contract_version", "project_id", "source_system", "event_id", "event_type", "schema_version"]) {
    if (!isString(body[key], 160)) return response(422, { error: "invalid_field", field: key });
  }
  if (!/^[a-zA-Z0-9._:-]+$/.test(body.project_id as string) ||
      !/^[a-zA-Z0-9._:-]+$/.test(body.source_system as string) ||
      !/^[a-zA-Z0-9._:-]+$/.test(body.event_id as string)) {
    return response(422, { error: "invalid_identifier_format" });
  }
  if (!allowedClassifications.has(String(body.data_classification))) {
    return response(422, { error: "invalid_data_classification" });
  }
  if (!allowedEvidence.has(String(body.evidence_type))) {
    return response(422, { error: "invalid_evidence_type" });
  }
  if (!isObject(body.payload)) return response(422, { error: "payload_must_be_object" });
  if (body.permission_context !== undefined && !isObject(body.permission_context)) {
    return response(422, { error: "permission_context_must_be_object" });
  }
  if (!validDate(body.occurred_at)) {
    return response(422, { error: "invalid_timestamp" });
  }
  if (body.confidence !== undefined && body.confidence !== null &&
      (typeof body.confidence !== "number" || body.confidence < 0 || body.confidence > 1)) {
    return response(422, { error: "confidence_must_be_between_0_and_1" });
  }
  // Contract version must exist in the central MY5 contract registry.
  const { data: contract, error: contractError } = await supabase.schema("core")
    .from("ai_contract")
    .select("version")
    .eq("version", body.contract_version as string)
    .maybeSingle();
  if (contractError) {
    console.error("ai_contract_lookup_failed", { code: contractError.code });
    return response(500, { error: "contract_lookup_failed" });
  }
  if (!contract) return response(422, { error: "contract_version_not_registered" });

  // Default-deny governance: only explicitly approved sources and event schemas may ingest.
  const { data: sourceRegistry, error: sourceRegistryError } = await supabase.schema("core")
    .from("ai_source_registry")
    .select("id,status,allowed_event_types,allowed_classifications")
    .eq("project_id", body.project_id as string)
    .eq("source_system", body.source_system as string)
    .maybeSingle();

  if (sourceRegistryError) {
    console.error("ai_source_registry_lookup_failed", { code: sourceRegistryError.code });
    return response(500, { error: "source_registry_lookup_failed" });
  }
  if (!sourceRegistry || sourceRegistry.status !== "ACTIVE") {
    return response(403, { error: "source_not_authorized" });
  }
  const allowedTypes = Array.isArray(sourceRegistry.allowed_event_types) ? sourceRegistry.allowed_event_types : [];
  const allowedClasses = Array.isArray(sourceRegistry.allowed_classifications) ? sourceRegistry.allowed_classifications : [];
  if (!allowedTypes.includes(body.event_type as string)) {
    return response(403, { error: "event_type_not_authorized" });
  }
  if (!allowedClasses.includes(body.data_classification as string)) {
    return response(403, { error: "data_classification_not_authorized" });
  }

  const { data: eventSchema, error: eventSchemaError } = await supabase.schema("core")
    .from("ai_event_schema_registry")
    .select("status,data_classification,evidence_type,schema_definition")
    .eq("source_registry_id", sourceRegistry.id)
    .eq("event_type", body.event_type as string)
    .eq("schema_version", body.schema_version as string)
    .maybeSingle();

  if (eventSchemaError) {
    console.error("ai_event_schema_lookup_failed", { code: eventSchemaError.code });
    return response(500, { error: "event_schema_lookup_failed" });
  }
  if (!eventSchema || eventSchema.status !== "ACTIVE") {
    return response(422, { error: "event_schema_not_active" });
  }
  if (eventSchema.data_classification !== body.data_classification || eventSchema.evidence_type !== body.evidence_type) {
    return response(422, { error: "event_schema_classification_mismatch" });
  }

  const payloadSchemaErrors = validateAgainstSchema(body.payload, eventSchema.schema_definition);
  if (payloadSchemaErrors.length > 0) {
    return response(422, {
      error: "payload_schema_validation_failed",
      details: payloadSchemaErrors,
    });
  }

  // Processing state is assigned by the backend; recorded_at is server-stamped and received_at is database-stamped.
  const row = {
    contract_version: body.contract_version,
    project_id: body.project_id,
    source_system: body.source_system,
    event_id: body.event_id,
    event_type: body.event_type,
    occurred_at: body.occurred_at ?? null,
    recorded_at: new Date().toISOString(),
    entity_type: isString(body.entity_type, 120) ? body.entity_type : null,
    entity_id: isString(body.entity_id, 200) ? body.entity_id : null,
    location_id: isString(body.location_id, 200) ? body.location_id : null,
    data_classification: body.data_classification,
    evidence_type: body.evidence_type,
    confidence: body.confidence ?? null,
    permission_context: body.permission_context ?? {},
    payload: body.payload,
    schema_version: body.schema_version,
    processing_status: "PENDING",
    correlation_id: isString(body.correlation_id, 200) ? body.correlation_id : null,
  };

  const { data, error } = await supabase.schema("core")
    .from("ai_ingest_events")
    .insert(row)
    .select("id,project_id,source_system,event_id,processing_status,received_at")
    .single();

  if (error?.code === "23505") {
    return response(409, { error: "duplicate_event", idempotency_key: [row.project_id, row.source_system, row.event_id].join(":") });
  }
  if (error) {
    console.error("ai_ingest_insert_failed", { code: error.code, message: error.message });
    return response(500, { error: "event_persist_failed", code: error.code ?? "unknown" });
  }
  return response(201, { accepted: true, event: data });
});