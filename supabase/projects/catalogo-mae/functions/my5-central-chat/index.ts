import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json; charset=utf-8"};
const reply = (status:number, body:Record<string,unknown>) => new Response(JSON.stringify(body),{status,headers:cors});
async function hash(v:string){const d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(v));return Array.from(new Uint8Array(d)).map(x=>x.toString(16).padStart(2,"0")).join("");}
const clean=(v:unknown,n:number)=>typeof v==="string"?v.trim().slice(0,n):"";

Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS") return new Response("ok",{headers:cors});
 if(req.method!=="POST") return reply(405,{ok:false,error:"Use POST."});
 const url=Deno.env.get("SUPABASE_URL"), key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
 if(!url||!key) return reply(503,{ok:false,error:"Atendimento temporariamente indisponível."});
 let body:Record<string,unknown>; try{body=await req.json();}catch{return reply(400,{ok:false,error:"Envie uma mensagem válida."});}
 const message=clean(body.message,2000), visitorId=clean(body.visitorId,200), pagePath=clean(body.pagePath,500)||"/";
 if(!message) return reply(400,{ok:false,error:"Digite sua mensagem."});
 if(visitorId.length<16) return reply(400,{ok:false,error:"Sessão inválida. Atualize a página e tente novamente."});
 const db=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false},db:{schema:"core"}});
 const ip=req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()||"unknown";
 const {data:allowed,error:rateError}=await db.rpc("my5_chat_consume_rate_limit",{p_key_hash:await hash(ip),p_limit:20});
 if(rateError) return reply(503,{ok:false,error:"Não foi possível validar o atendimento agora."});
 if(allowed!==true) return reply(429,{ok:false,error:"Muitas mensagens em pouco tempo. Aguarde um minuto."});
 const visitorHash=await hash(visitorId);
 const {data:conv,error:convErr}=await db.from("my5_chat_conversations").upsert({visitor_token_hash:visitorHash,page_path:pagePath,status:"open",updated_at:new Date().toISOString(),last_message_at:new Date().toISOString()},{onConflict:"visitor_token_hash"}).select("id").single();
 if(convErr||!conv) return reply(500,{ok:false,error:"Não foi possível iniciar a conversa."});
 const {error:saveErr}=await db.from("my5_chat_messages").insert({conversation_id:conv.id,role:"user",content:message,metadata:{page_path:pagePath}});
 if(saveErr) return reply(500,{ok:false,error:"Não foi possível registrar sua mensagem."});
 const {data:kb}=await db.from("my5_chat_knowledge").select("title,content,category,source_label,source_url").eq("published",true).eq("verified",true).limit(30);
 const historyResult=await db.from("my5_chat_messages").select("role,content").eq("conversation_id",conv.id).order("created_at",{ascending:false}).limit(12);
 const history=(historyResult.data||[]).reverse().filter((m:any)=>m.role==="user"||m.role==="assistant").map((m:any)=>({role:m.role,content:m.content}));
 const knowledge=(kb||[]).map((x:any)=>({title:x.title,content:x.content,source:x.source_label,url:x.source_url}));
 let answer="";
 const apiKey=Deno.env.get("OPENAI_API_KEY"), model=Deno.env.get("OPENAI_MODEL")||"gpt-4o-mini";
 if(apiKey){
  try{
   const r=await fetch("https://api.openai.com/v1/chat/completions",{method:"POST",headers:{"Authorization":"Bearer "+apiKey,"Content-Type":"application/json"},body:JSON.stringify({model,temperature:0.2,messages:[
    {role:"system",content:"Você é o canal central de atendimento MY5, em português do Brasil. Explique o ecossistema de forma clara e útil. Os quatro canais institucionais são: (1) Perfil MY5 de Helbert Souza: apresenta o fundador, a visão e os serviços MY5; (2) Reclame MY5: canal de reclamações, elogios e manifestações, com encaminhamento e acompanhamento conforme o sistema permitir; (3) MY5 Brasil: apresenta o ecossistema, a rede de empresas, categorias, módulos e conexões; (4) MY5 Produtos e Serviços: catálogo comercial para encontrar empresas, produtos e serviços. O atendimento acontece pelo chat, que deve identificar o assunto e encaminhar o visitante ao canal adequado. Não invente empresas, números, preços, prazos, funcionalidades concluídas, status de reclamações, integrações ou disponibilidade. Use somente a base verificada e o contexto do visitante. Se uma informação não estiver confirmada, diga que precisa ser conferida pela equipe. Para contato humano, informe WhatsApp +55 31 98106-6595 e link https://wa.me/5531981066595. Nunca diga que o envio de um contato publica ou ativa automaticamente uma empresa. Base verificada: "+knowledge.map((x:any)=>x.title+": "+x.content+" (fonte: "+(x.source||"não informada")+")").join("\n")},
    ...history
   ]})});
   if(r.ok){const j=await r.json();answer=j.choices?.[0]?.message?.content?.trim()||"";}
  }catch(_){}
 }
 if(!answer){
  const m=message.toLocaleLowerCase("pt-BR");
  if(/reclama|elogio|manifestação|manifestacao|protocolo/.test(m)) answer="O Reclame MY5 é o canal para registrar reclamações, elogios e manifestações. Conte o que aconteceu e informe como podemos retornar. O registro será encaminhado para análise; não vou afirmar um prazo ou status sem confirmação.";
  else if(/empresa|cadastrar|cadastro|parceria|anunciar|divulgar/.test(m)) answer="Podemos receber os dados da empresa para análise e contato. O cadastro não publica nem ativa automaticamente a empresa. Informe nome da empresa, responsável, telefone e cidade, ou use o WhatsApp MY5: https://wa.me/5531981066595.";
  else if(/produto|serviço|servico|fornecedor|catálogo|catalogo|comprar/.test(m)) answer="O MY5 Produtos e Serviços organiza a busca por empresas, produtos e serviços. Diga o que procura e em qual cidade para direcionarmos sua solicitação. Dados de preço e disponibilidade precisam ser confirmados no catálogo.";
  else if(/helbert|fundador|quem é|quem e|projeto|my5 brasil|módulo|modulo/.test(m)) answer="O Perfil MY5 de Helbert Souza apresenta a visão e a atuação do projeto; o MY5 Brasil apresenta o ecossistema, seus módulos, categorias e conexões. Posso explicar uma área específica ou encaminhar sua dúvida.";
  else answer="Olá! Este é o atendimento central MY5. Posso orientar sobre o Perfil MY5 de Helbert Souza, Reclame MY5, MY5 Brasil, Produtos e Serviços, cadastro de empresas, parcerias e busca de fornecedores. O que você precisa resolver?";
 }
 const {error:assistantErr}=await db.from("my5_chat_messages").insert({conversation_id:conv.id,role:"assistant",content:answer.slice(0,8000),source_refs:knowledge.map((x:any)=>({title:x.title,source:x.source,url:x.url})).filter((x:any)=>x.source)});
 if(assistantErr) return reply(500,{ok:false,error:"Não foi possível registrar a resposta."});
 await db.from("my5_chat_conversations").update({updated_at:new Date().toISOString(),last_message_at:new Date().toISOString()}).eq("id",conv.id);
 return reply(200,{ok:true,conversationId:conv.id,answer,aiEnabled:Boolean(apiKey),channel:"MY5 Atendimento Central",contact:{whatsapp:"https://wa.me/5531981066595"}});
});