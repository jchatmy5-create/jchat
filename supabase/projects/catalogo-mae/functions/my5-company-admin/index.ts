import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type","Access-Control-Allow-Methods":"GET, POST, OPTIONS","Content-Type":"application/json; charset=utf-8"};
const out=(s:number,b:Record<string,unknown>)=>new Response(JSON.stringify(b),{status:s,headers:cors});
const statuses=["new","triage","awaiting_info","under_review","approved","rejected","duplicate","archived"];
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS") return new Response("ok",{headers:cors});
 const url=Deno.env.get("SUPABASE_URL"), service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), anon=Deno.env.get("SUPABASE_ANON_KEY");
 if(!url||!service||!anon) return out(503,{ok:false,error:"Serviço indisponível."});
 const auth=req.headers.get("Authorization")||"";
 if(!auth.startsWith("Bearer ")) return out(401,{ok:false,error:"Autenticação obrigatória."});
 const userClient=createClient(url,anon,{global:{headers:{Authorization:auth}},auth:{persistSession:false,autoRefreshToken:false}});
 const {data:{user},error:userError}=await userClient.auth.getUser();
 if(userError||!user) return out(401,{ok:false,error:"Sessão inválida."});
 const app=user.app_metadata||{};
 const roles=Array.isArray(app.roles)?app.roles:[];
 const isAdmin=app.my5_admin===true||app.role==="admin"||app.role==="super_admin"||roles.includes("admin")||roles.includes("super_admin");
 if(!isAdmin) return out(403,{ok:false,error:"Acesso restrito à equipe administrativa MY5."});
 const db=createClient(url,service,{auth:{persistSession:false,autoRefreshToken:false},db:{schema:"core"}});
 if(req.method==="GET"){
  const u=new URL(req.url), status=u.searchParams.get("status"), search=u.searchParams.get("q")?.trim();
  let q=db.from("my5_chat_leads").select("*").order("criado_em",{ascending:false}).limit(100);
  if(status&&statuses.includes(status)) q=q.eq("status",status);
  if(search) q=q.or("empresa.ilike.%"+search.replace(/[%(),]/g," ")+ "%,nome.ilike.%"+search.replace(/[%(),]/g," ")+ "%,telefone.ilike.%"+search.replace(/[%(),]/g," ")+"%");
  const {data,error}=await q;
  if(error)return out(500,{ok:false,error:"Falha ao consultar fila."});
  return out(200,{ok:true,items:data||[]});
 }
 if(req.method!=="POST")return out(405,{ok:false,error:"Método não permitido."});
 let b:any;try{b=await req.json()}catch{return out(400,{ok:false,error:"JSON inválido."})}
 const id=typeof b.id==="string"?b.id:"", next=typeof b.status==="string"?b.status:"", note=typeof b.observacao==="string"?b.observacao.trim().slice(0,3000):null;
 if(!id||!statuses.includes(next))return out(400,{ok:false,error:"Informe cadastro e status válido."});
 const {data:before,error:readErr}=await db.from("my5_chat_leads").select("id,status,empresa_central_id").eq("id",id).maybeSingle();
 if(readErr||!before)return out(404,{ok:false,error:"Cadastro não encontrado."});
 const patch:any={status:next,atualizado_em:new Date().toISOString()};
 if(typeof b.responsavel==="string")patch.responsavel=b.responsavel.trim().slice(0,160);
 if(typeof b.proxima_acao==="string")patch.proxima_acao=b.proxima_acao.trim().slice(0,500);
 if(b.prazo_retorno===null)patch.prazo_retorno=null;
 else if(typeof b.prazo_retorno==="string"&&!Number.isNaN(Date.parse(b.prazo_retorno)))patch.prazo_retorno=new Date(b.prazo_retorno).toISOString();
 if(typeof b.observacao_interna==="string")patch.observacao_interna=b.observacao_interna.slice(0,5000);
 if(b.checklist_conferencia&&typeof b.checklist_conferencia==="object")patch.checklist_conferencia=b.checklist_conferencia;
 if(b.empresa_central_id===null)patch.empresa_central_id=null;
 else if(typeof b.empresa_central_id==="string"){
  const centralId=b.empresa_central_id.trim();
  if(centralId&&!/^[1-9][0-9]*$/.test(centralId))return out(400,{ok:false,error:"ID central inválido; informe o ID numérico do Catálogo Mãe."});
  if(centralId){
   const {data:centralCompany,error:centralError}=await db.from("empresas").select("id").eq("id",centralId).maybeSingle();
   if(centralError)return out(502,{ok:false,error:"Não foi possível validar o ID no Catálogo Mãe."});
   if(!centralCompany)return out(404,{ok:false,error:"Empresa central não encontrada no Catálogo Mãe."});
   patch.empresa_central_id=centralId;
  }else patch.empresa_central_id=null;
 }
 if(typeof b.possivel_duplicidade_de==="string")patch.possivel_duplicidade_de=b.possivel_duplicidade_de;
 if(next==="under_review"||next==="approved"||next==="rejected"){patch.conferido_em=new Date().toISOString();patch.conferido_por=user.email||user.id;}
 const effectiveCentralId=patch.empresa_central_id===undefined?before.empresa_central_id:patch.empresa_central_id;
 if(next==="approved"&&!effectiveCentralId)return out(409,{ok:false,error:"Para aprovar, vincule primeiro o ID numérico da empresa no Catálogo Mãe. Não criaremos empresa duplicada automaticamente."});
 const {data:updated,error:updateErr}=await db.from("my5_chat_leads").update(patch).eq("id",id).select("*").single();
 if(updateErr)return out(500,{ok:false,error:"Não foi possível atualizar o cadastro."});
 const {error:eventErr}=await db.from("my5_chat_lead_events").insert({lead_id:id,evento:"status_alterado",status_anterior:before.status,status_novo:next,observacao:note,responsavel:user.email||user.id});
 if(eventErr)return out(500,{ok:false,error:"Cadastro atualizado, mas o histórico falhou; conferir auditoria."});
 return out(200,{ok:true,item:updated});
});