// Conecta um número de WhatsApp do Zernio como canal oficial do CRM.
// action 'list_accounts' { apiKey }                       -> contas de WhatsApp da chave
// action 'connect' { apiKey, accountId, channelName, departmentId? } -> cria o canal e o webhook
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  ZERNIO_API_URL,
  ZERNIO_WEBHOOK_EVENTS,
  parseZernioAccounts,
  zernioPhoneNumberId,
} from "../_shared/zernio.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

async function zernioGet(apiKey: string, path: string) {
  const res = await fetch(`${ZERNIO_API_URL}${path}`, { headers: { Authorization: `Bearer ${apiKey}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = body?.error;
    throw new Error(res.status === 401 ? 'Chave de API do Zernio inválida' : (typeof err === 'string' ? err : err?.message) || `Zernio HTTP ${res.status}`);
  }
  return body;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  try {
    const token = (req.headers.get('Authorization') || '').replace('Bearer ', '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) throw new Error('Unauthorized');

    const { data: profile } = await supabase.from('profiles').select('tenant_id').eq('id', user.id).single();
    if (!profile?.tenant_id) throw new Error('Tenant not found');
    const tenantId = profile.tenant_id;

    const { action, apiKey, accountId, channelName, departmentId } = await req.json();
    if (!apiKey) throw new Error('Informe a chave de API do Zernio');

    const accounts = parseZernioAccounts(await zernioGet(apiKey, '/accounts?platform=whatsapp'));

    if (action === 'list_accounts') {
      return json({ success: true, accounts });
    }

    if (action !== 'connect') throw new Error('Ação inválida');
    if (!accountId || !channelName) throw new Error('Informe a conta e o nome do canal');

    const account = accounts.find((a) => a.id === accountId);
    if (!account) throw new Error('Conta de WhatsApp não encontrada nesta chave do Zernio');

    const phoneNumberId = zernioPhoneNumberId(account.id);
    const { data: existing } = await supabase
      .from('cloudapi_configs')
      .select('id')
      .eq('phone_number_id', phoneNumberId)
      .eq('is_active', true)
      .maybeSingle();
    if (existing) throw new Error('Este número do Zernio já está conectado no CRM');

    // 1. Canal
    const { data: channel, error: channelError } = await supabase
      .from('whatsapp_channels')
      .insert({
        tenant_id: tenantId,
        name: channelName,
        phone: account.phone.replace(/\D/g, '') || account.phone,
        type: 'official',
        status: 'connected',
        department_id: departmentId || null,
        session_data: {
          provider: 'zernio',
          zernio_account_id: account.id,
          verified_name: account.name,
          quality_rating: account.qualityRating,
          waba_id: account.wabaId,
        },
      })
      .select('id')
      .single();
    if (channelError) throw new Error('Falha ao criar o canal: ' + channelError.message);

    const rollback = async () => {
      await supabase.from('cloudapi_configs').delete().eq('channel_id', channel.id);
      await supabase.from('whatsapp_channels').delete().eq('id', channel.id);
    };

    const webhookSecret = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
    const webhookUrl = `${supabaseUrl}/functions/v1/zernio-webhook?channel=${channel.id}`;

    try {
      // 2. Config "oficial" usada pelo envio e pelo processamento de mensagens
      const { error: cfgError } = await supabase.from('cloudapi_configs').insert({
        tenant_id: tenantId,
        channel_id: channel.id,
        phone_number_id: phoneNumberId,
        waba_id: account.wabaId || null,
        access_token: 'zernio',
        verify_token: crypto.randomUUID().replace(/-/g, ''),
        is_active: true,
        webhook_configured: true,
      });
      if (cfgError) throw new Error('Falha ao salvar a configuração: ' + cfgError.message);

      // 3. Webhook no Zernio, só para esta conta
      const whRes = await fetch(`${ZERNIO_API_URL}/webhooks/settings`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `crm-space-${channel.id.slice(0, 8)}`,
          url: webhookUrl,
          events: ZERNIO_WEBHOOK_EVENTS,
          secret: webhookSecret,
          accountIds: [account.id],
        }),
      });
      const whBody = await whRes.json().catch(() => ({}));
      if (!whRes.ok || whBody?.success === false) {
        const err = whBody?.error;
        throw new Error('Falha ao criar o webhook no Zernio: ' + ((typeof err === 'string' ? err : err?.message) || `HTTP ${whRes.status}`));
      }

      // 4. Dados do Zernio
      const { error: zcError } = await supabase.from('zernio_configs').insert({
        tenant_id: tenantId,
        channel_id: channel.id,
        api_key: apiKey,
        account_id: account.id,
        account_name: account.name,
        phone: account.phone,
        webhook_id: whBody?.webhook?._id || whBody?.webhook?.id || null,
        webhook_secret: webhookSecret,
      });
      if (zcError) throw new Error('Falha ao salvar a configuração do Zernio: ' + zcError.message);
    } catch (e) {
      await rollback();
      throw e;
    }

    return json({ success: true, channelId: channel.id, phoneNumber: account.phone, verifiedName: account.name });
  } catch (error) {
    console.error('[zernio-connect] Error:', error);
    return json({ success: false, error: error instanceof Error ? error.message : 'Unknown error' }, 400);
  }
});
