// Envio pelo canal oficial (Zernio) a partir do n8n, com saída para o canal não oficial.
//
// Sempre responde 200 com { oficial: boolean }. Quando oficial = false, o n8n segue
// pelo nó antigo (whatsapp-instance). Assim os fluxos continuam funcionando enquanto
// o template não é aprovado ou quando a Meta não deixa mandar texto livre.
//
// modo "template": manda o template se ele estiver APROVADO (consulta ao vivo no Zernio).
// modo "texto": manda texto livre só se a conversa já está no canal oficial e o cliente
//   falou nas últimas 24 h. Se "abertura" = true e a conversa é oficial, não manda nada
//   (o template já foi) e devolve oficial = true, pulado = true.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { ZERNIO_API_URL, isZernioPhoneNumberId, parseZernioTemplates, normalizeZernioTemplateStatus } from "../_shared/zernio.ts";
import { normalizeTemplateParams, renderTemplateText, insideServiceWindow, phoneSuffix } from "../_shared/oficial-envio.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-oficial-token',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase = createClient(supabaseUrl, serviceKey);
  const nao = (motivo: string, extra: Record<string, unknown> = {}) => {
    console.log('[Oficial Envio] não enviado:', motivo, extra);
    return json({ oficial: false, motivo, ...extra });
  };

  try {
    const body = await req.json();
    const { modo, channelId, telefone, contact_id, texto, abertura, template } = body || {};
    if (!channelId || !telefone || !['template', 'texto'].includes(modo)) {
      return nao('parametros_invalidos');
    }

    // Autorização: service role (chamadas internas) ou o token do canal (header x-oficial-token).
    // A anon key não basta, porque ela é pública e isto manda mensagem pelo número oficial.
    const bearer = (req.headers.get('Authorization') || '').replace('Bearer ', '');
    const sendToken = req.headers.get('x-oficial-token') || '';
    let autorizado = bearer === serviceKey;
    if (!autorizado && sendToken) {
      const { data: tk } = await supabase
        .from('zernio_configs')
        .select('id')
        .eq('channel_id', channelId)
        .eq('send_token', sendToken)
        .eq('is_active', true)
        .maybeSingle();
      autorizado = !!tk;
    }
    if (!autorizado) return json({ oficial: false, erro: 'Não autorizado' }, 401);

    const { data: config } = await supabase
      .from('cloudapi_configs')
      .select('channel_id, tenant_id, phone_number_id, is_active')
      .eq('channel_id', channelId)
      .eq('is_active', true)
      .maybeSingle();
    if (!config || !isZernioPhoneNumberId(config.phone_number_id)) return nao('canal_oficial_nao_encontrado');
    const tenantId = config.tenant_id;

    // Contato e conversa aberta mais recente
    let contactId: string | null = contact_id || null;
    if (!contactId) {
      const { data: contact } = await supabase
        .from('contacts')
        .select('id')
        .eq('tenant_id', tenantId)
        .like('phone', `%${phoneSuffix(telefone)}`)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      contactId = contact?.id ?? null;
    }
    let conversa: any = null;
    if (contactId) {
      const { data } = await supabase
        .from('conversations')
        .select('id, channel_id, last_client_message_at')
        .eq('tenant_id', tenantId)
        .eq('contact_id', contactId)
        .in('status', ['open', 'pending'])
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      conversa = data;
    }

    let sendPayload: Record<string, unknown>;
    let conteudoSalvo: string;
    let tipoSalvo: 'text' | 'template';

    if (modo === 'texto') {
      if (!conversa || conversa.channel_id !== channelId) return nao('conversa_nao_esta_no_oficial');
      if (abertura) {
        // Só pula a abertura da IA se o template saiu agora há pouco nesta conversa
        const desde = new Date(Date.now() - 15 * 60 * 1000).toISOString();
        const { data: tplRecente } = await supabase
          .from('messages')
          .select('id')
          .eq('conversation_id', conversa.id)
          .eq('is_from_me', true)
          .eq('message_type', 'template')
          .gte('created_at', desde)
          .limit(1)
          .maybeSingle();
        if (tplRecente) return json({ oficial: true, pulado: true, motivo: 'template_ja_enviado' });
        return nao('abertura_sem_template');
      }
      if (!insideServiceWindow(conversa.last_client_message_at)) return nao('fora_da_janela_24h');
      const t = String(texto ?? '').trim();
      if (!t) return nao('texto_vazio');
      sendPayload = { type: 'text', content: t };
      conteudoSalvo = t;
      tipoSalvo = 'text';
    } else {
      const name = String(template?.name || '').trim();
      const language = String(template?.language || 'pt_BR');
      if (!name) return nao('template_sem_nome');

      const { data: zc } = await supabase
        .from('zernio_configs')
        .select('api_key, account_id')
        .eq('channel_id', channelId)
        .eq('is_active', true)
        .maybeSingle();
      if (!zc) return nao('zernio_nao_configurado');

      // Status ao vivo no Zernio (não depende do botão Sincronizar)
      const res = await fetch(`${ZERNIO_API_URL}/whatsapp/templates?accountId=${encodeURIComponent(zc.account_id)}`, {
        headers: { Authorization: `Bearer ${zc.api_key}` },
      });
      const tj = await res.json().catch(() => ({}));
      if (!res.ok) return nao('erro_consultando_templates', { http: res.status });
      const tpl = parseZernioTemplates(tj).find((x) => x.name === name && x.language === language);
      if (!tpl) return nao('template_nao_encontrado');

      // Aproveita para atualizar o status na aba Templates do CRM
      await supabase
        .from('meta_message_templates')
        .update({ status: normalizeZernioTemplateStatus(tpl.status), updated_at: new Date().toISOString() })
        .eq('tenant_id', tenantId)
        .eq('name', name)
        .eq('language', language);

      if (String(tpl.status).toUpperCase() !== 'APPROVED') return nao('template_nao_aprovado', { status: tpl.status });

      const params = normalizeTemplateParams(template?.params);
      const components = params.length
        ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }]
        : [];
      sendPayload = { type: 'template', template: { name, language, components } };
      conteudoSalvo = renderTemplateText(tpl.components as any[], params) || `[Template: ${name}]`;
      tipoSalvo = 'template';
    }

    // Envia pelo cloudapi-send-message (que já sabe falar com o Zernio)
    const sendRes = await fetch(`${supabaseUrl}/functions/v1/cloudapi-send-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${serviceKey}` },
      body: JSON.stringify({ channelId, phone: telefone, ...sendPayload, conversationId: conversa?.id }),
    });
    const sendJson = await sendRes.json().catch(() => ({}));
    if (!sendRes.ok || sendJson?.success === false) {
      return nao('erro_no_envio', { erro: sendJson?.error || `HTTP ${sendRes.status}` });
    }

    // O envio oficial não volta como eco: grava na conversa e passa a conversa para o canal oficial
    if (conversa?.id) {
      const agora = new Date().toISOString();
      await supabase.from('messages').insert({
        conversation_id: conversa.id,
        contact_id: contactId,
        content: conteudoSalvo,
        message_type: tipoSalvo,
        is_from_me: true,
        status: 'sent',
        whatsapp_message_id: sendJson.messageId || null,
        tenant_id: tenantId,
      });
      await supabase
        .from('conversations')
        .update({
          channel_id: channelId,
          last_message_at: agora,
          last_message_preview: conteudoSalvo.slice(0, 100),
          last_message_is_from_me: true,
          updated_at: agora,
        })
        .eq('id', conversa.id);
    }

    return json({ oficial: true, messageId: sendJson.messageId || null, conversation_id: conversa?.id || null });
  } catch (e) {
    console.error('[Oficial Envio] erro:', e);
    return nao('erro_interno', { erro: e instanceof Error ? e.message : String(e) });
  }
});
