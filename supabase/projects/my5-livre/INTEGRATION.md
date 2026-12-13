# MY5 Livre — integração de conhecimento institucional

## Escopo

Integração unidirecional e somente leitura na origem:

- Origem: Catálogo Mãe (`qnqegnvlrgxaiwplgphl`), tabela `core.my5_chat_knowledge`.
- Destino: MY5 Livre (`pyyofmhukiwcgcyxwhgq`), tabela `jchat.knowledge`.
- Direção: `CATALOGO_MAE_TO_MY5_LIVRE`.
- Conteúdo permitido: somente seis slugs institucionais explicitamente permitidos no código, desde que estejam simultaneamente verificados e publicados.
- Não transferir empresas, produtos, serviços, categorias, subcategorias, localidades, anúncios, usuários, visitantes, leads, credenciais, conversas ou mensagens.
- Não escrever no Catálogo Mãe. Não sincronizar o chat comercial comprador-vendedor.

## Funções incluídas

1. `my5-livre-knowledge-export` (Catálogo Mãe): GET autenticado; consulta apenas documentos permitidos de `core.my5_chat_knowledge`.
2. `my5-livre-knowledge-sync` (MY5 Livre): POST autenticado; consulta o exportador e faz upsert apenas em `jchat.knowledge`. Preserva registros com slug igual pertencentes a outra origem; não apaga conteúdo antigo.

Ambas devem ser implantadas com `verify_jwt=false` porque usam token de serviço dedicado no header Bearer. A função valida o token no próprio código. Não usar nem compartilhar `SUPABASE_SERVICE_ROLE_KEY` entre projetos.

## Secrets necessários

Gerar um segredo aleatório de alta entropia (mínimo 32 caracteres) e cadastrar o MESMO valor, sem mostrá-lo no chat:

- Catálogo Mãe: `MY5_LIVRE_KNOWLEDGE_TOKEN`
- MY5 Livre: `MY5_LIVRE_KNOWLEDGE_TOKEN`
- MY5 Livre: `MY5_CATALOG_KNOWLEDGE_URL=https://qnqegnvlrgxaiwplgphl.supabase.co/functions/v1/my5-livre-knowledge-export`

O runtime de cada Edge Function usa as variáveis nativas `SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY` do próprio projeto. Nunca copiar essas chaves entre projetos.

## Implantação e homologação

Implantar primeiro o exportador no Catálogo Mãe, depois o sincronizador no MY5 Livre. Executar manualmente o POST autenticado do sincronizador. Conferir no MY5 Livre:

- apenas os slugs permitidos aparecem/atualizam;
- todos os registros importados têm `source_project='qnqegnvlrgxaiwplgphl'`, `source_verified=true`, `source_published=true`;
- registros locais com slug em conflito são ignorados;
- conversas e mensagens de `jchat` e `marketplace` não são lidas nem alteradas;
- nenhum dado é escrito no Catálogo Mãe.

Não promover o destino no roteador central para `ready` até testar o contrato e confirmar autenticação, origem, destino e escopo. Esta entrega não ativa encaminhamento de conversas entre projetos.
