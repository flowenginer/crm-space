// Recebe os eventos do Zernio de um canal oficial (…/zernio-webhook?channel=<id>),
// confere a assinatura e repassa ao cloudapi-webhook no formato da Meta, que já
// cria contato, conversa e mensagem, distribui e dispara automações.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  brPhoneVariants,
  digitsOnly,
  verifyZernioSignature,
  zernioPhoneNumberId,
  zernioReceivedToCloudApiValue,
  zernioStatusToCloudApiValue,
} from "../_shared/zernio.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-zernio-signature',
};

const ok = (body: unknown = { success: true }, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (req.method !== 'POST') return ok({ error: 'Method not allowed' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase = createClient(supabaseUrl, serviceKey);

  try {
    const rawBody = await req.text();
    const channelId = new URL(req.url).searchParams.get('channel');
    if (!channelId) return ok({ error: 'channel is required' }, 400);

    const { data: zc } = await supabase
      .from('zernio_configs')
      .select('channel_id, account_id, webhook_secret')
      .eq('channel_id', channelId)
      .eq('is_active', true)
      .maybeSingle();
    if (!zc) return ok({ error: 'channel not found' }, 404);

    const signature = req.headers.get('X-Zernio-Signature') || req.headers.get('X-Late-Signature');
    if (!(await verifyZernioSignature(zc.webhook_secret, rawBody, signature))) {
      console.warn('[zernio-webhook] Invalid signature for channel', channelId);
      return ok({ error: 'Invalid signature' }, 401);
    }

    const event = JSON.parse(rawBody);
    const eventAccountId = event?.account?.accountId || event?.account?.id;
    if (eventAccountId && eventAccountId !== zc.account_id) {
      console.log('[zernio-webhook] Event for another account, ignoring:', eventAccountId);
      return ok();
    }

    const phoneNumberId = zernioPhoneNumberId(zc.account_id);
    let value: any = null;

    if (event?.event === 'message.received') {
      value = zernioReceivedToCloudApiValue(event, phoneNumberId);
      // Guarda a conversa do Zernio para responder a este número
      const zConversationId = event?.message?.conversationId || event?.conversation?.id;
      const from = digitsOnly(event?.message?.sender?.phoneNumber || event?.message?.sender?.id);
      if (value && zConversationId && from) {
        await supabase.from('zernio_conversations').upsert(
          brPhoneVariants(from).map((phone) => ({
            channel_id: zc.channel_id,
            phone,
            zernio_conversation_id: zConversationId,
            updated_at: new Date().toISOString(),
          })),
          { onConflict: 'channel_id,phone' },
        );
      }
    } else {
      value = zernioStatusToCloudApiValue(event, phoneNumberId);
    }

    if (!value) {
      console.log('[zernio-webhook] Event ignored:', event?.event);
      return ok();
    }

    const res = await fetch(`${supabaseUrl}/functions/v1/cloudapi-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${serviceKey}` },
      body: JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{ id: zc.account_id, changes: [{ field: 'messages', value }] }],
      }),
    });
    if (!res.ok) {
      // Devolve erro para o Zernio tentar de novo
      console.error('[zernio-webhook] cloudapi-webhook failed:', res.status, await res.text());
      return ok({ error: 'processing failed' }, 502);
    }
    return ok();
  } catch (error) {
    console.error('[zernio-webhook] Error:', error);
    return ok({ error: error instanceof Error ? error.message : 'Unknown error' }, 500);
  }
});
