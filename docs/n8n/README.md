# n8n: enviar pelo canal oficial (Zernio) com o canal antigo como reserva

Os fluxos **SITE | EMPREGA MAIS LEADS FORMS** e **CRISCIA | EMPREGA MAIS IA** passam a tentar o
canal oficial primeiro. Os nós antigos (`whatsapp-instance`) continuam no fluxo e só são usados
quando o oficial não pode mandar.

Quem decide é a função `whatsapp-oficial-envio` do CRM. Ela sempre responde `{ "oficial": true | false, "motivo": "..." }`.

| Situação | O que acontece |
|---|---|
| Template `inscricao_concluida` ainda não aprovado | `oficial: false` (`template_nao_aprovado`), segue pelo nó antigo |
| Template aprovado | Manda pelo oficial, grava a mensagem na conversa e passa a conversa para o canal oficial |
| IA respondendo um lead que falou pelo oficial nas últimas 24 h | Manda pelo oficial |
| IA com a conversa no oficial, mas fora das 24 h (follow-up, lembrete) | `oficial: false` (`fora_da_janela_24h`), segue pelo nó antigo |
| Abertura da IA logo depois do template | Não manda nada (`pulado: true`), porque o template já fez a abertura |
| Qualquer erro no oficial | `oficial: false`, segue pelo nó antigo |

O status do template é consultado direto no Zernio a cada envio. Não precisa clicar em
Sincronizar. A consulta também atualiza a aba Templates do CRM.

## Token

Os nós mandam o header `x-oficial-token`. O valor fica na coluna `send_token` da tabela `zernio_configs`:

```sql
select send_token from zernio_configs where channel_id = '88b12315-f3dc-4249-a6fd-eaea4642499c';
```

Depois de colar os nós, troque `COLE_O_TOKEN_AQUI` por esse valor.

## Fluxo SITE | EMPREGA MAIS LEADS FORMS

Copie o conteúdo de `site-emprega-mais-nos-oficial.json` e cole no canvas (Ctrl+V). São 4 nós.

**Lead novo:**

1. Ligue `Distribuir Lead Emprega Mais1` → `Oficial: enviar template` → `Atendente é a Criscia?`, e remova a ligação direta antiga entre os dois.
2. Em `Atendente é a Criscia?`, troque o valor da esquerda para
   `{{ $('Distribuir Lead Emprega Mais1').item.json.assigned_to.id }}`.
3. Ligue a saída **false** de `Atendente é a Criscia?` em `Enviou pelo oficial?`, no lugar de `Enviar Mensagem WhatsApp`.
4. Em `Enviou pelo oficial?`:
   - **true** → `Sistema Master`
   - **false** → `Enviar Mensagem WhatsApp` (nó antigo, que continua ligado em `Sistema Master`)
5. A saída **true** de `Atendente é a Criscia?` continua em `Call 'CRISCIA | EMPREGA MAIS IA'`.

**Lead que já existe:**

1. As duas ligações que hoje vão para `Enviar Mensagem WhatsApp3` passam a ir para `Oficial: template (lead existente)`:
   - a saída false de `Lead existe?`;
   - a saída de erro de `Criar Contato1`.
2. Em `Enviou pelo oficial? (lead existente)`:
   - **true** → `Buscar atendente do lead`
   - **false** → `Enviar Mensagem WhatsApp3` (nó antigo, que continua ligado em `Buscar atendente do lead`)
3. Em `Buscar atendente do lead`, troque o parâmetro `phone` para
   `like.*{{ String($('Normalizar Lead').first().json.dados.telefone).replace(/\D/g, '').slice(-8) }}`.
   Hoje ele lê o telefone da resposta do nó antigo, que não roda quando o envio vai pelo oficial.

## Fluxo CRISCIA | EMPREGA MAIS IA

Copie o conteúdo de `criscia-nos-oficial.json` e cole no canvas. São 2 nós.

1. Ligue `Dividir em blocos` → `Oficial: enviar texto`, no lugar de `Enviar pelo CRM Space`.
2. Em `Enviou pelo oficial?`:
   - **true** → `Registrar envio da Criscia`
   - **false** → `Enviar pelo CRM Space` (nó antigo, que continua ligado em `Registrar envio da Criscia`)
3. Em `Enviar pelo CRM Space`, troque o JSON do corpo por:
   ```
   {{ JSON.stringify({ action: "send", channelId: "818a7e58-4076-447d-aa40-01cab1b91e0a", phone: $('Dividir em blocos').item.json.telefone, type: "text", content: $('Dividir em blocos').item.json.content }) }}
   ```
   Ele passa a vir depois do IF, então `$json` deixou de ser o bloco da mensagem.

Não precisa mudar a entrada `Mensagem recebida (CRM Space)`. Quando o lead responde pelo
oficial, o CRM mantém a conversa atribuída à Criscia e manda o mesmo webhook de hoje.

## Template `inscricao_concluida`

| Variável | Valor |
|---|---|
| `{{1}}` | Primeiro nome de quem preencheu (responsável ou jovem) |
| `{{2}}` | Nome do jovem |
| `{{3}}` | Idade + " anos" |
| `{{4}}` | Experiência |
| `{{5}}` | Dificuldade |
| `{{6}}` | Bairro |
| `{{7}}` | "Próprio jovem" ou o nome e a relação do responsável |

Valores vazios viram "Não informado", porque a Meta recusa parâmetro vazio.

## Limites

- Follow-ups e lembretes da Criscia fora das 24 h saem pelo número antigo. Para que saiam pelo
  oficial, cada um precisa de um template aprovado.
- Antes do lead responder, a Meta não aceita texto livre pelo oficial. Por isso a abertura da
  IA é pulada quando o template já saiu.
