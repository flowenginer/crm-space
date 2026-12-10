import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { shouldTriggerDistribution } from "../_shared/lead-distribution-decision.ts";
import { buildReactionConversationUpdate } from "../_shared/reaction-conversation-update.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Detecta se um conteúdo é um placeholder de mensagem não decifrável (nosso ou do provedor)
function isUndecryptablePlaceholder(content: string | null | undefined): boolean {
  if (!content) return false;
  return content.includes('[Undecryptable]')
    || content.includes('descriptografar')
    || content.startsWith('📢 Mensagem inicial do lead (conteúdo não disponível')
    || content.startsWith('📢 Mensagem via anúncio')
    || content.startsWith('📢 Lead chegou via anúncio');
}

// Gera variações do telefone para busca (com e sem 9º dígito brasileiro)
function getPhoneVariations(phone: string): string[] {
  const digits = phone.replace(/\D/g, '');
  const variations: string[] = [digits];
  
  // Versão com código do país se não tiver
  if (!digits.startsWith('55') && digits.length >= 10) {
    variations.push(`55${digits}`);
  }
  
  // Versão sem código do país
  if (digits.startsWith('55')) {
    variations.push(digits.slice(2));
  }
  
  // Extrair DDD e resto do número
  const hasCountry = digits.startsWith('55');
  const baseNumber = hasCountry ? digits.slice(2) : digits;
  const ddd = baseNumber.slice(0, 2);
  const rest = baseNumber.slice(2);
  
  // Se tem 9 dígitos após DDD e começa com 9, tentar SEM o 9
  if (rest.length === 9 && rest.startsWith('9')) {
    const without9 = rest.slice(1);
    variations.push(`55${ddd}${without9}`);
    variations.push(`${ddd}${without9}`);
  }
  
  // Se tem 8 dígitos após DDD, tentar COM o 9 na frente
  if (rest.length === 8) {
    const with9 = `9${rest}`;
    variations.push(`55${ddd}${with9}`);
    variations.push(`${ddd}${with9}`);
  }
  
  return [...new Set(variations)];
}

// Download media from Facebook and upload to Supabase Storage
async function downloadAndUploadMedia(
  supabase: any, 
  mediaId: string, 
  messageType: string, 
  conversationId: string,
  accessToken: string
): Promise<string | null> {
  try {
    console.log(`[CloudAPI] Downloading media: ${mediaId} for conversation ${conversationId}`);
    
    // 1. Get download URL from Facebook
    const mediaInfoResponse = await fetch(
      `https://graph.facebook.com/v19.0/${mediaId}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const mediaInfo = await mediaInfoResponse.json();
    
    if (!mediaInfo.url) {
      console.error('[CloudAPI] No URL in media info:', mediaInfo);
      return null;
    }
    
    console.log(`[CloudAPI] Got media URL, mime_type: ${mediaInfo.mime_type}`);
    
    // 2. Download the file
    const mediaResponse = await fetch(mediaInfo.url, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    
    if (!mediaResponse.ok) {
      console.error('[CloudAPI] Failed to download media:', mediaResponse.status);
      return null;
    }
    
    const mediaBuffer = await mediaResponse.arrayBuffer();
    
    // 3. Determine extension from mime type
    const mimeType = mediaInfo.mime_type || 'application/octet-stream';
    const extensionMap: Record<string, string> = {
      'audio/ogg': 'ogg',
      'audio/mpeg': 'mp3',
      'audio/mp4': 'm4a',
      'audio/amr': 'amr',
      'audio/aac': 'aac',
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'video/mp4': 'mp4',
      'video/3gpp': '3gp',
      'application/pdf': 'pdf',
    };
    
    let extension = extensionMap[mimeType.split(';')[0]] || mimeType.split('/')[1]?.split(';')[0] || 'bin';
    const fileName = `${conversationId}/${Date.now()}_${mediaId}.${extension}`;
    
    // 4. Upload to Supabase Storage
    const { data: uploadData, error: uploadError } = await supabase.storage
      .from('conversation-attachments')
      .upload(fileName, mediaBuffer, {
        contentType: mimeType,
        cacheControl: '3600'
      });
    
    if (uploadError) {
      console.error('[CloudAPI] Upload error:', uploadError);
      return null;
    }
    
    // 5. Get public URL
    const { data: { publicUrl } } = supabase.storage
      .from('conversation-attachments')
      .getPublicUrl(fileName);
    
    console.log(`[CloudAPI] Media uploaded successfully: ${publicUrl}`);
    return publicUrl;
  } catch (error) {
    console.error('[CloudAPI] Error downloading/uploading media:', error);
    return null;
  }
}


// Mídia que já chega com URL pública (canal oficial via Zernio)
async function downloadLinkAndUpload(
  supabase: any,
  link: string,
  mimeType: string | undefined,
  conversationId: string
): Promise<string | null> {
  try {
    const res = await fetch(link);
    if (!res.ok) {
      console.error('[CloudAPI] Failed to download media link:', res.status);
      return null;
    }
    const mime = (mimeType || res.headers.get('content-type') || 'application/octet-stream').toString();
    const base = mime.split(';')[0].trim();
    const extMap: Record<string, string> = {
      'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/amr': 'amr', 'audio/aac': 'aac',
      'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
      'video/mp4': 'mp4', 'video/3gpp': '3gp', 'application/pdf': 'pdf',
    };
    const ext = extMap[base] || base.split('/')[1] || 'bin';
    const key = (link.split('?')[0].split('/').pop() || 'media').replace(/\.[A-Za-z0-9]+$/, '').replace(/[^A-Za-z0-9_-]/g, '_').slice(-60);
    const fileName = `${conversationId}/${Date.now()}_${key}.${ext}`;
    const { error: uploadError } = await supabase.storage
      .from('conversation-attachments')
      .upload(fileName, await res.arrayBuffer(), { contentType: mime, cacheControl: '3600' });
    if (uploadError) {
      console.error('[CloudAPI] Upload error (link):', uploadError);
      return null;
    }
    const { data: { publicUrl } } = supabase.storage.from('conversation-attachments').getPublicUrl(fileName);
    console.log(`[CloudAPI] Media (link) uploaded successfully: ${publicUrl}`);
    return publicUrl;
  } catch (error) {
    console.error('[CloudAPI] Error downloading media link:', error);
    return null;
  }
}

async function fetchIncomingMedia(
  supabase: any,
  media: any,
  messageType: string,
  conversationId: string,
  accessToken: string | null | undefined
): Promise<string | null> {
  if (media?.link) return downloadLinkAndUpload(supabase, media.link, media.mime_type, conversationId);
  if (media?.id && accessToken) return downloadAndUploadMedia(supabase, media.id, messageType, conversationId, accessToken);
  return null;
}

serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  try {
    const url = new URL(req.url);
    
    // Webhook verification (GET request from Meta)
    if (req.method === 'GET') {
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge');

      console.log('Webhook verification request:', { mode, token, challenge });

      if (mode === 'subscribe' && token) {
        // Find config with matching verify_token
        const { data: config } = await supabase
          .from('cloudapi_configs')
          .select('id, verify_token')
          .eq('verify_token', token)
          .eq('is_active', true)
          .single();

        if (config) {
          // Mark webhook as configured
          await supabase
            .from('cloudapi_configs')
            .update({ webhook_configured: true })
            .eq('id', config.id);

          console.log('Webhook verified for config:', config.id);
          return new Response(challenge, { 
            status: 200,
            headers: { ...corsHeaders, 'Content-Type': 'text/plain' }
          });
        }
      }

      console.error('Webhook verification failed: Invalid token');
      return new Response('Forbidden', { status: 403, headers: corsHeaders });
    }

    // Handle incoming webhooks (POST)
    if (req.method === 'POST') {
      const body = await req.json();
      console.log('Received webhook:', JSON.stringify(body, null, 2));

      // Process each entry
      const entries = body.entry || [];
      
      for (const entry of entries) {
        const changes = entry.changes || [];
        
        for (const change of changes) {
          const field = change.field;
          const value = change.value;

          // Log the webhook - tenant_id will be determined from phone_number_id
          // First try to get tenant_id from the value.metadata.phone_number_id
          let webhookTenantId: string | null = null;
          const phoneNumberId = value?.metadata?.phone_number_id;
          if (phoneNumberId) {
            const { data: configForLog } = await supabase
              .from('cloudapi_configs')
              .select('tenant_id')
              .eq('phone_number_id', phoneNumberId)
              .eq('is_active', true)
              .single();
            webhookTenantId = configForLog?.tenant_id || null;
          }

          await supabase.from('cloudapi_webhook_logs').insert({
            event_type: field,
            payload: change,
            processed: false,
            tenant_id: webhookTenantId, // CORREÇÃO: Adicionar tenant_id
          });

          // A Meta envia status com field="messages" mas com array "statuses" no value
          // Verificar o conteúdo do payload ao invés de confiar apenas no field
          if (value.statuses && value.statuses.length > 0) {
            // Evento de status (sent, delivered, read, failed)
            console.log('[CloudAPI] Processing status update from webhook, count:', value.statuses.length);
            await processStatuses(supabase, value);
          } else if (value.messages && value.messages.length > 0) {
            // Mensagem nova recebida
            await processMessages(supabase, value);
          } else if (field === 'calls' || (value.calls && value.calls.length > 0)) {
            await processCalls(supabase, value);
          }
        }
      }

      return new Response(JSON.stringify({ success: true }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    return new Response('Method not allowed', { status: 405, headers: corsHeaders });
  } catch (error) {
    console.error('Webhook error:', error);
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return new Response(JSON.stringify({ error: errorMessage }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});

async function processMessages(supabase: any, value: any) {
  const metadata = value.metadata;
  const messages = value.messages || [];
  const contacts = value.contacts || [];
  
  const phoneNumberId = metadata?.phone_number_id;

  // Find the channel/config for this phone_number_id
  const { data: config } = await supabase
    .from('cloudapi_configs')
    .select('id, tenant_id, channel_id, access_token')
    .eq('phone_number_id', phoneNumberId)
    .eq('is_active', true)
    .single();

  if (!config) {
    console.log('No config found for phone_number_id:', phoneNumberId);
    return;
  }

  // Buscar o department_id configurado no canal
  let channelDepartmentId: string | null = null;
  if (config.channel_id) {
    const { data: channelInfo } = await supabase
      .from('whatsapp_channels')
      .select('department_id')
      .eq('id', config.channel_id)
      .single();
    channelDepartmentId = channelInfo?.department_id || null;
    console.log('[CloudAPI] Channel department_id:', channelDepartmentId);
  }

  for (const message of messages) {
    const from = message.from;
    const messageType = message.type;
    const timestamp = new Date(parseInt(message.timestamp) * 1000);
    
    // Handle REACTIONS separately - they update existing messages, not create new ones
    if (messageType === 'reaction') {
      console.log('[CloudAPI] 🎯 Processing reaction:', {
        emoji: message.reaction?.emoji,
        target_message_id: message.reaction?.message_id,
        from,
      });
      
      await processReaction(supabase, message, from, config.tenant_id);
      continue; // Skip normal message processing for reactions
    }
    
    // Get contact name
    const contact = contacts.find((c: any) => c.wa_id === from);
    const contactName = contact?.profile?.name || from;
    
    // Detect Click-to-WhatsApp Ad referral (72h window)
    const referral = message.referral;
    const isCTWA = referral?.source_type === 'ad';
    
    if (referral) {
      console.log('[CloudAPI] 📢 Referral detected:', {
        source_type: referral.source_type,
        source_id: referral.source_id,
        headline: referral.headline,
        isCTWA,
      });
    }

    console.log('Processing message:', {
      from,
      type: messageType,
      timestamp,
      contactName,
      tenantId: config.tenant_id,
      hasReferral: !!referral,
      isCTWA,
    });

    // Find or create contact - COM MATCH FLEXÍVEL DE TELEFONE
    // Buscar contato por variações do telefone (com e sem 9º dígito brasileiro)
    const phoneVariations = getPhoneVariations(from);
    console.log('[CloudAPI] Phone variations for search:', phoneVariations);

    const { data: existingContact } = await supabase
      .from('contacts')
      .select('id, phone, assigned_to')
      .in('phone', phoneVariations)
      .eq('tenant_id', config.tenant_id)
      .order('created_at', { ascending: true }) // Pegar o mais antigo
      .limit(1)
      .maybeSingle();

    let contactId = existingContact?.id;
    let isNewContact = false;

    if (existingContact) {
      console.log(`[CloudAPI] ✅ Found existing contact with phone ${existingContact.phone} (searched: ${from})`);
    }

    if (!contactId) {
      // Normalizar telefone para armazenamento (sempre com 55 e 9º dígito)
      let normalizedPhone = from.replace(/\D/g, '');
      if (!normalizedPhone.startsWith('55')) {
        normalizedPhone = `55${normalizedPhone}`;
      }
      // Se tem 12 dígitos (55 + DDD + 8), adicionar o 9
      if (normalizedPhone.length === 12) {
        const ddd = normalizedPhone.slice(2, 4);
        const rest = normalizedPhone.slice(4);
        normalizedPhone = `55${ddd}9${rest}`;
      }
      
      console.log(`[CloudAPI] Creating new contact with normalized phone: ${normalizedPhone} (original: ${from})`);
      const { data: newContact } = await supabase
        .from('contacts')
        .insert({
          phone: normalizedPhone,
          full_name: contactName,
          tenant_id: config.tenant_id,
          origin: isCTWA ? 'meta_ads' : 'whatsapp',
        })
        .select('id')
        .single();
      contactId = newContact?.id;
      isNewContact = true;
    }

    // Find or create conversation - COM MIGRAÇÃO AUTOMÁTICA DE CANAL
    let conversationId: string | undefined;
    let isNewConversation = false;
    
    // 1. Primeiro, tentar encontrar conversa aberta existente NO MESMO CANAL
    const { data: existingConversation } = await supabase
      .from('conversations')
      .select('id, channel_id')
      .eq('contact_id', contactId)
      .eq('channel_id', config.channel_id)
      .eq('status', 'open')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingConversation?.id) {
      conversationId = existingConversation.id;
    } else {
      // 2. Se não encontrou, buscar conversa aberta EM QUALQUER CANAL para este contato
      const { data: anyChannelConversation } = await supabase
        .from('conversations')
        .select('id, channel_id, assigned_to, department_id, status')
        .eq('contact_id', contactId)
        .eq('tenant_id', config.tenant_id)
        .in('status', ['open', 'pending'])
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (anyChannelConversation) {
        // 3. Verificar se realmente houve mudança de canal
        const oldChannelId = anyChannelConversation.channel_id;
        const channelActuallyChanged = oldChannelId !== config.channel_id;
        
        if (channelActuallyChanged) {
          // Migrar a conversa para o novo canal (mantém atendente e departamento)
          console.log(`[CloudAPI] 🔄 Migrating conversation ${anyChannelConversation.id} from channel ${oldChannelId} to ${config.channel_id}`);
          
          await supabase
            .from('conversations')
            .update({
              channel_id: config.channel_id,
              updated_at: new Date().toISOString(),
            })
            .eq('id', anyChannelConversation.id);

          // 4. Registrar evento de mudança de canal no histórico (APENAS se canal mudou)
          await supabase.from('conversation_events').insert({
            conversation_id: anyChannelConversation.id,
            event_type: 'channel_changed',
            tenant_id: config.tenant_id,
            data: {
              from_channel_id: oldChannelId,
              to_channel_id: config.channel_id,
              reason: 'client_message_from_different_channel',
              preserved: {
                assigned_to: anyChannelConversation.assigned_to,
                department_id: anyChannelConversation.department_id,
              }
            }
          });

          console.log(`[CloudAPI] ✅ Conversation migrated successfully - Agent and department preserved`);
        }

        conversationId = anyChannelConversation.id;
      } else {
        // 5. Nenhuma conversa encontrada - criar nova COM departamento do canal e dados CTWA
        console.log(`[CloudAPI] Creating new conversation with department_id: ${channelDepartmentId}, isCTWA: ${isCTWA}`);
        const { data: newConversation, error: convError } = await supabase
          .from('conversations')
          .insert({
            contact_id: contactId,
            channel_id: config.channel_id,
            tenant_id: config.tenant_id,
            status: 'open',
            department_id: channelDepartmentId, // Departamento configurado no canal
            referral_source: isCTWA ? 'ctwa_ad' : (referral?.source_type || null),
            referral_data: referral || null,
          })
          .select('id')
          .single();
        
        if (convError) {
          // Se erro de chave duplicada, buscar a conversa que foi criada por outro processo
          if (convError.code === '23505') {
            console.log('[CloudAPI] Duplicate key detected, fetching existing conversation');
            const { data: existingConv } = await supabase
              .from('conversations')
              .select('id')
              .eq('contact_id', contactId)
              .eq('channel_id', config.channel_id)
              .eq('status', 'open')
              .order('created_at', { ascending: false })
              .limit(1)
              .single();
            conversationId = existingConv?.id;
          } else {
            console.error('[CloudAPI] Error creating conversation:', convError);
          }
        } else {
          conversationId = newConversation?.id;
          isNewConversation = true;
        }
      }
    }

    // If we have a referral and conversation exists, update referral data if not already set
    if (referral && conversationId) {
      const { error: referralUpdateError } = await supabase
        .from('conversations')
        .update({
          referral_source: isCTWA ? 'ctwa_ad' : referral.source_type,
          referral_data: referral,
        })
        .eq('id', conversationId)
        .is('referral_data', null); // Only if not already set
      
      if (!referralUpdateError) {
        console.log(`[CloudAPI] 📢 Updated conversation ${conversationId} with CTWA referral data`);
      }
    }

    let content = '';
    let mediaUrl = null;

    switch (messageType) {
      case 'text':
        content = message.text?.body || '';
        break;
      case 'image':
        content = message.image?.caption || '[Imagem]';
        mediaUrl = await fetchIncomingMedia(supabase, message.image, 'image', conversationId!, config.access_token);
        break;
      case 'audio':
        content = '[Áudio]';
        mediaUrl = await fetchIncomingMedia(supabase, message.audio, 'audio', conversationId!, config.access_token);
        break;
      case 'video':
        content = message.video?.caption || '[Vídeo]';
        mediaUrl = await fetchIncomingMedia(supabase, message.video, 'video', conversationId!, config.access_token);
        break;
      case 'document':
        content = message.document?.filename || '[Documento]';
        mediaUrl = await fetchIncomingMedia(supabase, message.document, 'document', conversationId!, config.access_token);
        break;
      case 'sticker':
        content = '[Sticker]';
        mediaUrl = await fetchIncomingMedia(supabase, message.sticker, 'sticker', conversationId!, config.access_token);
        break;
      case 'interactive':
        // Quick reply button or list selection
        if (message.interactive?.button_reply) {
          content = message.interactive.button_reply.title || '[Botão]';
          console.log('[CloudAPI] Interactive button_reply:', message.interactive.button_reply);
          
          // Check for call permission response
          const buttonId = message.interactive.button_reply.id;
          if (buttonId === 'call_permission_granted' || buttonId === 'call_permission_accepted') {
            console.log('[CloudAPI] 📞 Call permission GRANTED by user');
            await updateCallPermissionStatus(supabase, from, config.tenant_id, 'granted');
          } else if (buttonId === 'call_permission_denied' || buttonId === 'call_permission_rejected') {
            console.log('[CloudAPI] 📞 Call permission DENIED by user');
            await updateCallPermissionStatus(supabase, from, config.tenant_id, 'denied');
          }
        } else if (message.interactive?.list_reply) {
          content = message.interactive.list_reply.title || '[Lista]';
          console.log('[CloudAPI] Interactive list_reply:', message.interactive.list_reply);
        } else if (message.interactive?.nfm_reply) {
          // Native Flow Message reply - includes call_permission responses
          console.log('[CloudAPI] Interactive nfm_reply:', JSON.stringify(message.interactive.nfm_reply, null, 2));
          const nfmName = message.interactive.nfm_reply?.name;
          const nfmBody = message.interactive.nfm_reply?.body;
          const nfmResponseJson = message.interactive.nfm_reply?.response_json;
          
          // Check if this is a call permission response
          if (nfmName === 'call_permission_request' || nfmBody?.includes('call_permission')) {
            // Parse the response to determine if granted or denied
            let permissionGranted = false;
            if (nfmResponseJson) {
              try {
                const responseData = JSON.parse(nfmResponseJson);
                permissionGranted = responseData.permission === 'granted' || responseData.accepted === true;
              } catch (e) {
                // If parsing fails, check raw body
                permissionGranted = nfmBody?.toLowerCase().includes('accept') || 
                                   nfmBody?.toLowerCase().includes('grant') ||
                                   nfmBody?.toLowerCase().includes('yes');
              }
            }
            
            if (permissionGranted) {
              console.log('[CloudAPI] 📞 Call permission GRANTED via nfm_reply');
              await updateCallPermissionStatus(supabase, from, config.tenant_id, 'granted');
              content = '✅ Permissão de chamada concedida';
            } else {
              console.log('[CloudAPI] 📞 Call permission DENIED via nfm_reply');
              await updateCallPermissionStatus(supabase, from, config.tenant_id, 'denied');
              content = '❌ Permissão de chamada negada';
            }
        } else {
            content = nfmBody || '[Resposta de formulário]';
          }
        } else if (message.interactive?.call_permission_reply) {
          // Native call permission response from Meta
          const callPermReply = message.interactive.call_permission_reply;
          console.log('[CloudAPI] Call permission reply received:', JSON.stringify(callPermReply, null, 2));
          
          // Check if permission was granted
          // response can be: "accept" (granted) or "decline" (denied)
          const permissionGranted = callPermReply.response === 'accept';
          
          if (permissionGranted) {
            console.log('[CloudAPI] 📞 Call permission GRANTED via call_permission_reply');
            await updateCallPermissionStatus(supabase, from, config.tenant_id, 'granted');
            content = '✅ Permissão de chamada concedida';
          } else {
            console.log('[CloudAPI] 📞 Call permission DENIED via call_permission_reply');
            await updateCallPermissionStatus(supabase, from, config.tenant_id, 'denied');
            content = '❌ Permissão de chamada negada';
          }
        } else {
          content = '[Interativo]';
        }
        break;
      case 'button':
        // Simple button response (template button clicks)
        content = message.button?.text || '[Botão]';
        console.log('[CloudAPI] Button message:', message.button);
        break;
      case 'contacts':
        // vCard contact shared by client
        const vCardContact = message.contacts?.[0];
        if (vCardContact) {
          const contactNameVCard = vCardContact.name?.formatted_name || 
                            vCardContact.name?.first_name || 
                            'Contato';
          const contactPhoneVCard = vCardContact.phones?.[0]?.phone || 
                             vCardContact.phones?.[0]?.wa_id || '';
          content = `📇 ${contactNameVCard}${contactPhoneVCard ? ` (${contactPhoneVCard})` : ''}`;
          console.log('[CloudAPI] vCard contact received:', contactNameVCard, contactPhoneVCard);
        } else {
          content = '[Contato]';
        }
        break;
      case 'location':
        // Location shared by client
        const loc = message.location;
        if (loc) {
          const locName = loc.name || '';
          const locAddress = loc.address || '';
          content = `📍 ${locName || 'Localização'}${locAddress ? ` - ${locAddress}` : ''} (${loc.latitude}, ${loc.longitude})`;
          console.log('[CloudAPI] Location received:', loc);
        } else {
          content = '[Localização]';
        }
        break;
      default:
        content = `[${messageType}]`;
        console.log('[CloudAPI] Unknown message type:', messageType, JSON.stringify(message));
    }

    // Handle undecryptable messages - replace with CTWA ad info when available
    if (isUndecryptablePlaceholder(content)) {
      console.log('[CloudAPI] ⚠️ Undecryptable message detected, checking for CTWA referral data...');
      if (referral) {
        const headline = referral.headline || '';
        const body = referral.body || referral.greetingMessageBody || '';
        const sourceApp = referral.sourceApp || referral.source_app || '';
        const parts = [];
        if (headline) parts.push(headline);
        if (body) parts.push(body);
        content = parts.length > 0 
          ? `📢 Mensagem via anúncio${sourceApp ? ` (${sourceApp})` : ''}:\n${parts.join('\n')}`
          : `📢 Lead chegou via anúncio${sourceApp ? ` do ${sourceApp}` : ''}`;
        console.log('[CloudAPI] ✅ Replaced undecryptable with CTWA content:', content);
      } else {
        content = '📢 Mensagem inicial do lead (conteúdo não disponível - abra o WhatsApp no celular para visualizar)';
        console.log('[CloudAPI] ℹ️ Replaced undecryptable with friendly message (no referral data)');
      }
    }

    // Check for reply/quote context
    let replyToMessageId = null;
    if (message.context?.id) {
      console.log('[CloudAPI] Looking for quoted message:', message.context.id);
      const { data: quotedMsg } = await supabase
        .from('messages')
        .select('id')
        .eq('whatsapp_message_id', message.context.id)
        .single();
      
      if (quotedMsg) {
        replyToMessageId = quotedMsg.id;
        console.log('[CloudAPI] Found quoted message, reply_to_message_id:', replyToMessageId);
      } else {
        console.log('[CloudAPI] Quoted message not found in database');
      }
    }

    // Linha de base da conversa ANTES do insert. O trigger update_last_client_message_at
    // dispara no INSERT gravando created_at (= agora); numa reentrega antiga isso abriria
    // a janela de 24h indevidamente. Guardamos o estado anterior para poder restaurar.
    const { data: convBaseline } = await supabase
      .from('conversations')
      .select('last_message_at, last_client_message_at, last_message_preview, last_message_is_from_me')
      .eq('id', conversationId)
      .single();

    // Check idempotency - prevent duplicate inserts from repeated webhooks
    const { data: existingMsg } = await supabase
      .from('messages')
      .select('id, content')
      .eq('whatsapp_message_id', message.id)
      .maybeSingle();

    let insertedMessage: { id: string } | null = null;
    let insertError: any = null;

    if (existingMsg) {
      // Se a mensagem salva era um placeholder de "não decifrável" e agora chegou o conteúdo
      // real (reenvio da Meta após a sessão de criptografia sincronizar), recuperar o conteúdo
      // real em vez de descartá-lo para sempre
      if (isUndecryptablePlaceholder(existingMsg.content) && !isUndecryptablePlaceholder(content) && content.trim() !== '') {
        console.log('[CloudAPI] ✅ Real content recovered for previously undecryptable message:', message.id);
        await supabase
          .from('messages')
          .update({ content, message_type: messageType, media_url: mediaUrl })
          .eq('id', existingMsg.id);

        // Se essa era a última mensagem da conversa, atualizar o preview também
        // (evita que a lista de conversas continue mostrando o placeholder indecifrável)
        if (conversationId) {
          await supabase
            .from('conversations')
            .update({ last_message_preview: content.substring(0, 100) })
            .eq('id', conversationId)
            .eq('last_message_preview', (existingMsg.content ?? '').substring(0, 100));
        }
      } else {
        console.log('[CloudAPI] ⚠️ Message already exists, skipping insert:', message.id);
      }
      insertedMessage = existingMsg;
    } else {
      // Insert message (usando whatsapp_message_id que é a coluna correta)
      const { data, error } = await supabase.from('messages').insert({
        conversation_id: conversationId,
        contact_id: contactId,
        tenant_id: config.tenant_id,
        content,
        message_type: messageType,
        media_url: mediaUrl,
        is_from_me: false,
        whatsapp_message_id: message.id,
        reply_to_message_id: replyToMessageId,
      }).select('id').single();
      
      insertedMessage = data;
      insertError = error;
    }

    if (insertError) {
      console.error('[CloudAPI] ❌ Error inserting message:', insertError.message, {
        messageType,
        conversationId,
        content: content.substring(0, 50),
        whatsapp_message_id: message.id,
      });
      // DO NOT update conversation preview if message insert failed
      // This prevents "ghost previews" where preview shows but message doesn't exist
      continue;
    }
    
    console.log('[CloudAPI] ✅ Message ready:', insertedMessage?.id, 'type:', messageType);

    // Only update conversation if message was successfully inserted/found
    // Update conversation - incrementar unread_count usando SQL direto
    await supabase.rpc('increment_unread', { conv_id: conversationId });

    // Guarda de monotonicidade: a Meta reentrega webhooks antigos (fila de retry apos
    // indisponibilidade). Sem esta guarda, o replay de uma mensagem velha gravava seu
    // timestamp por cima e fechava a janela de 24h de uma conversa em que o cliente
    // acabou de falar. Timestamp de conversa so anda para frente, nunca para tras.
    const messageTime = timestamp.getTime();
    const isNewerThanLastMessage = !convBaseline?.last_message_at
      || messageTime > new Date(convBaseline.last_message_at).getTime();
    const isNewerThanLastClientMessage = !convBaseline?.last_client_message_at
      || messageTime > new Date(convBaseline.last_client_message_at).getTime();

    // Sempre gravamos valor explicito: o novo (mensagem mais recente) ou a linha de base
    // (reentrega antiga), o que tambem desfaz a gravacao que o trigger fez no INSERT.
    const conversationUpdate: Record<string, unknown> = { is_unread: true };

    if (isNewerThanLastMessage) {
      conversationUpdate.last_message_at = timestamp.toISOString();
      conversationUpdate.last_message_preview = content.substring(0, 100);
      conversationUpdate.last_message_is_from_me = false;
    } else {
      conversationUpdate.last_message_at = convBaseline?.last_message_at;
      conversationUpdate.last_message_preview = convBaseline?.last_message_preview;
      conversationUpdate.last_message_is_from_me = convBaseline?.last_message_is_from_me;
    }

    conversationUpdate.last_client_message_at = isNewerThanLastClientMessage
      ? timestamp.toISOString() // Abre janela de 24 horas
      : convBaseline?.last_client_message_at;

    if (!isNewerThanLastMessage || !isNewerThanLastClientMessage) {
      console.log('[CloudAPI] ⏪ Reentrega antiga detectada, restaurando timestamps da conversa:', {
        whatsapp_message_id: message.id,
        message_timestamp: timestamp.toISOString(),
        baseline_last_message_at: convBaseline?.last_message_at,
        baseline_last_client_message_at: convBaseline?.last_client_message_at,
      });
    }

    const { data: conversationData } = await supabase
      .from('conversations')
      .update(conversationUpdate)
      .eq('id', conversationId)
      .select('department_id, assigned_to, status, priority, unread_count, created_at')
      .single();

    // Disparar webhook de mensagem recebida com dados enriquecidos
    try {
      const supabaseUrl = Deno.env.get('SUPABASE_URL');
      const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
      
      // Buscar dados completos do contato
      const { data: contactData } = await supabase
        .from('contacts')
        .select('id, full_name, phone, email, lead_status, lead_score')
        .eq('id', contactId)
        .single();

      // Buscar nome do departamento
      let departmentData = null;
      if (conversationData?.department_id) {
        const { data: dept } = await supabase
          .from('departments')
          .select('id, name')
          .eq('id', conversationData.department_id)
          .single();
        departmentData = dept;
      }

      // Buscar dados do agente atribuído
      let agentData = null;
      if (conversationData?.assigned_to) {
        const { data: agent } = await supabase
          .from('profiles')
          .select('id, full_name, email')
          .eq('id', conversationData.assigned_to)
          .single();
        agentData = agent;
      }

      // Buscar nome do canal
      let channelData = null;
      if (config.channel_id) {
        const { data: channel } = await supabase
          .from('whatsapp_channels')
          .select('id, name, phone')
          .eq('id', config.channel_id)
          .single();
        channelData = channel;
      }
      
      await fetch(`${supabaseUrl}/functions/v1/dispatch-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${serviceRoleKey}`,
        },
        body: JSON.stringify({
          action: 'dispatch',
          event: {
            type: 'message.received',
            data: {
              message: {
                id: insertedMessage?.id,
                whatsapp_message_id: message.id,
                type: messageType,
                content,
                media_url: mediaUrl,
                timestamp: timestamp.toISOString(),
              },
              contact: {
                id: contactId,
                name: contactData?.full_name || contactName,
                phone: contactData?.phone || from,
                email: contactData?.email || null,
                lead_status: contactData?.lead_status || null,
                lead_score: contactData?.lead_score || null,
              },
              conversation: {
                id: conversationId,
                status: conversationData?.status || 'open',
                priority: conversationData?.priority || null,
                unread_count: conversationData?.unread_count || 0,
                created_at: conversationData?.created_at || null,
              },
              department: {
                id: conversationData?.department_id || null,
                name: departmentData?.name || null,
              },
              channel: {
                id: config.channel_id,
                name: channelData?.name || null,
                phone_number: channelData?.phone || null,
              },
              agent: agentData ? {
                id: agentData.id,
                name: agentData.full_name,
                email: agentData.email,
              } : null,
            },
            context: {
              department: { id: conversationData?.department_id },
              channel: { id: config.channel_id },
              assigned_to: conversationData?.assigned_to,
              tenant_id: config.tenant_id,
            },
          },
        }),
      });
      console.log('[CloudAPI] Webhook dispatched for message.received');
    } catch (webhookError) {
      console.error('[CloudAPI] Error dispatching webhook:', webhookError);
    }

    // ============================================================
    // TRIGGER KEYWORD AUTOMATIONS (chatbot flows)
    // ============================================================
    try {
      console.log(`[CloudAPI] 🤖 Checking keyword automations for received message...`);
      
      await supabase.functions.invoke('process-flow-triggers', {
        body: {
          trigger_type: 'keyword',
          tenant_id: config.tenant_id,
          contact_id: contactId,
          channel_id: config.channel_id,
          conversation_id: conversationId,
          message_content: content,
        }
      });
      
      console.log('[CloudAPI] ✅ Keyword automations check completed');
    } catch (flowError) {
      // Não falhar a mensagem se automação falhar
      console.error('[CloudAPI] ⚠️ Error triggering flow automations:', flowError);
    }

    // ============================================================
    // TRIGGER FIRST_MESSAGE AUTOMATIONS (se conversa nova)
    // ============================================================
    if (isNewConversation) {
      try {
        console.log(`[CloudAPI] 🆕 New conversation detected, triggering first_message automation...`);
        
        await supabase.functions.invoke('process-flow-triggers', {
          body: {
            trigger_type: 'first_message',
            tenant_id: config.tenant_id,
            contact_id: contactId,
            channel_id: config.channel_id,
            conversation_id: conversationId,
            message_content: content,
          }
        });
        
        console.log('[CloudAPI] ✅ First message automation check completed');
      } catch (flowError) {
        console.error('[CloudAPI] ⚠️ Error triggering first_message automation:', flowError);
      }
    }

    // ============================================================
    // TRIGGER LEAD DISTRIBUTION (rodizio) - conversa nova
    // Ver docs/spec-distribuicao-automatica-leads.md secao 5 (Opcao A) e 7.1 (R5)
    // ============================================================
    if (isNewConversation && conversationId) {
      try {
        const { data: distributionSettings, error: distributionSettingsError } = await supabase
          .from('company_settings')
          .select('lead_distribution_enabled, lead_distribution_department_id')
          .eq('tenant_id', config.tenant_id)
          .maybeSingle();

        if (distributionSettingsError) {
          console.error('[CloudAPI] ⚠️ Error fetching lead distribution settings:', distributionSettingsError);
        } else {
          const decision = shouldTriggerDistribution({
            isNewConversation,
            conversationDepartmentId: channelDepartmentId,
            distributionEnabled: distributionSettings?.lead_distribution_enabled === true,
            distributionDepartmentId: distributionSettings?.lead_distribution_department_id ?? null,
          });

          if (!decision.shouldTrigger) {
            console.log(`[CloudAPI] Lead distribution not triggered: ${decision.reason}`);
          } else {
            console.log('[CloudAPI] 🎯 Triggering lead distribution (rodizio)...');

            // Fire-and-forget (risco R1): a distribuicao nao pode atrasar o
            // webhook nem derrubar o recebimento da mensagem se falhar.
            const distributionPromise = supabase.functions
              .invoke('distribute-lead', { body: { contact_id: contactId } })
              .then((result: { error?: unknown } | null) => {
                if (result?.error) {
                  console.error('[CloudAPI] ⚠️ Lead distribution returned an error:', result.error);
                } else {
                  console.log('[CloudAPI] ✅ Lead distribution invoked successfully');
                }
              })
              .catch((distributionError: unknown) => {
                console.error('[CloudAPI] ⚠️ Error invoking lead distribution:', distributionError);
              });

            const edgeRuntime = (globalThis as { EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void } }).EdgeRuntime;
            if (edgeRuntime) {
              edgeRuntime.waitUntil(distributionPromise);
            }
            // Sem EdgeRuntime disponivel: a promise segue sem await, best-effort.
          }
        }
      } catch (distributionError) {
        console.error('[CloudAPI] ⚠️ Error triggering lead distribution:', distributionError);
      }
    }

    // ============================================================
    // TRIGGER NEW_CONTACT AUTOMATIONS + WEBHOOK (se contato novo)
    // ============================================================
    if (isNewContact) {
      try {
        console.log(`[CloudAPI] 🆕 New contact detected, triggering new_contact automation...`);

        await supabase.functions.invoke('process-flow-triggers', {
          body: {
            trigger_type: 'new_contact',
            tenant_id: config.tenant_id,
            contact_id: contactId,
            channel_id: config.channel_id,
            conversation_id: conversationId,
            message_content: content,
          }
        });

        console.log('[CloudAPI] ✅ New contact automation check completed');
      } catch (flowError) {
        console.error('[CloudAPI] ⚠️ Error triggering new_contact automation:', flowError);
      }

      try {
        const supabaseUrl = Deno.env.get('SUPABASE_URL');
        const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

        // Dados do anúncio Meta (Click-to-WhatsApp), quando o lead veio de um anúncio
        const ad = referral ? {
          source_type: referral.source_type || null,
          source_id: referral.source_id || null,
          source_url: referral.source_url || null,
          headline: referral.headline || null,
          body: referral.body || null,
          media_type: referral.media_type || null,
          ctwa_clid: referral.ctwa_clid || null,
        } : null;

        // Buscar atendente atribuído (a distribuição automática, se configurada, já rodou
        // antes deste ponto, pois o trigger new_contact acima é aguardado de forma síncrona)
        let agent: { id: string; name: string | null } | null = null;
        if (conversationId) {
          const { data: convData } = await supabase
            .from('conversations')
            .select('assigned_to')
            .eq('id', conversationId)
            .maybeSingle();
          if (convData?.assigned_to) {
            const { data: agentData } = await supabase
              .from('profiles')
              .select('id, full_name')
              .eq('id', convData.assigned_to)
              .maybeSingle();
            if (agentData) {
              agent = { id: agentData.id, name: agentData.full_name };
            }
          }
        }

        await fetch(`${supabaseUrl}/functions/v1/dispatch-webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${serviceRoleKey}`,
          },
          body: JSON.stringify({
            action: 'dispatch',
            event: {
              type: 'contact.created',
              data: {
                contact: {
                  id: contactId,
                  name: contactName,
                  phone: from,
                  origin: isCTWA ? 'meta_ads' : 'whatsapp',
                },
                conversation: conversationId ? { id: conversationId } : null,
                channel: { id: config.channel_id },
                agent,
                referral_source: isCTWA ? 'ctwa_ad' : (referral?.source_type || null),
                ad,
                referral_data: referral || null,
              },
              context: {
                channel: { id: config.channel_id },
                tenant_id: config.tenant_id,
              },
            },
          }),
        });
        console.log('[CloudAPI] Webhook dispatched for contact.created');
      } catch (webhookError) {
        console.error('[CloudAPI] ⚠️ Error dispatching contact.created webhook:', webhookError);
      }
    }
  }
}

async function processStatuses(supabase: any, value: any) {
  const statuses = value.statuses || [];
  
  console.log(`[CloudAPI] Processing ${statuses.length} status updates`);
  
  for (const status of statuses) {
    const messageId = status.id;
    const statusValue = status.status; // sent, delivered, read, failed
    const timestamp = new Date(parseInt(status.timestamp) * 1000);

    console.log('[CloudAPI] Updating message status:', { 
      whatsappMessageId: messageId, 
      status: statusValue, 
      timestamp: timestamp.toISOString() 
    });

    // Map Cloud API status to our status
    const statusMap: Record<string, string> = {
      'sent': 'sent',
      'delivered': 'delivered',
      'read': 'read',
      'failed': 'failed',
    };

    // Usar whatsapp_message_id que é a coluna correta
    const { error } = await supabase
      .from('messages')
      .update({ status: statusMap[statusValue] || statusValue })
      .eq('whatsapp_message_id', messageId);

    if (error) {
      console.error('[CloudAPI] Error updating message status:', error);
    } else {
      console.log('[CloudAPI] Message status updated successfully:', statusValue);
    }
  }
}

async function processCalls(supabase: any, value: any) {
  const metadata = value.metadata;
  const calls = value.calls || [];
  const phoneNumberId = metadata?.phone_number_id;

  // Find the config for this phone_number_id
  const { data: config } = await supabase
    .from('cloudapi_configs')
    .select('id, tenant_id, channel_id, calling_enabled')
    .eq('phone_number_id', phoneNumberId)
    .eq('is_active', true)
    .single();

  if (!config) {
    console.log('[Calls] No config found for phone_number_id:', phoneNumberId);
    return;
  }

  if (!config.calling_enabled) {
    console.log('[Calls] Calling not enabled for config:', config.id);
    return;
  }
  
  for (const call of calls) {
    const callId = call.id;
    const from = call.from;
    const to = call.to;
    
    // Normalizar campos para lowercase (Meta envia em MAIÚSCULO às vezes)
    const rawStatus = call.status; // ringing, accepted, rejected, terminated, completed, failed
    const rawDirection = call.direction; // user_initiated, business_initiated
    const rawEvent = call.event; // connect, terminate, etc
    const status = String(rawStatus || '').toLowerCase();
    const direction = String(rawDirection || '').toLowerCase();
    const event = String(rawEvent || '').toLowerCase();
    
    const timestamp = new Date(parseInt(call.timestamp) * 1000);
    const duration = call.duration; // in seconds
    const errorCode = call.error?.code;
    const mediaType = call.media_type; // audio, video
    const session = call.session; // Contains SDP offer/answer
    const sdpType = String(session?.sdp_type || '').toLowerCase();

    console.log('[Calls] Processing call event:', { 
      callId, 
      from, 
      to, 
      rawStatus,
      rawDirection,
      rawEvent,
      status, // normalizado
      direction, // normalizado
      event, // normalizado
      sdpType, // normalizado
      duration,
      mediaType,
      hasSDP: !!session?.sdp,
      sdpLength: session?.sdp?.length || 0,
      timestamp 
    });

    // Find contact
    const phone = direction === 'user_initiated' ? from : to;
    const { data: contact } = await supabase
      .from('contacts')
      .select('id, full_name, avatar_url')
      .eq('phone', phone)
      .eq('tenant_id', config.tenant_id)
      .single();

    // Find existing call log
    const { data: existingCall } = await supabase
      .from('call_logs')
      .select('id, start_time, user_id, conversation_id')
      .eq('whatsapp_call_id', callId)
      .single();

    let callLogId = existingCall?.id;

    if (existingCall) {
      // Update existing call
      const updates: Record<string, any> = {
        call_status: status,
        updated_at: new Date().toISOString(),
      };

      if (status === 'completed' || status === 'terminated') {
        updates.end_time = timestamp.toISOString();
        if (duration) {
          updates.duration_seconds = duration;
        }
      }

      if (errorCode) {
        updates.error_code = errorCode;
      }

      await supabase
        .from('call_logs')
        .update(updates)
        .eq('id', existingCall.id);
    } else if (contact) {
      // Create new call log
      const { data: newCallLog } = await supabase
        .from('call_logs')
        .insert({
          contact_id: contact.id,
          tenant_id: config.tenant_id,
          channel_id: config.channel_id,
          whatsapp_call_id: callId,
          call_type: 'whatsapp',
          direction: direction === 'user_initiated' ? 'inbound' : 'outbound',
          call_status: status,
          start_time: timestamp.toISOString(),
          call_date: timestamp.toISOString().split('T')[0],
          call_time: timestamp.toTimeString().split(' ')[0],
          user_id: null, // Will be set when agent answers
        })
        .select('id')
        .single();

      callLogId = newCallLog?.id;
    }

    // Broadcast incoming calls via Realtime
    // Comparar com valores normalizados
    if ((status === 'ringing' || event === 'ringing') && direction === 'user_initiated') {
      console.log('[Calls] Broadcasting incoming call to agents');
      
      // Subscribe to channel before sending to ensure reliable delivery
      const incomingChannel = supabase.channel('incoming-calls');
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          console.warn('[Calls] incoming-calls channel subscription timeout');
          resolve();
        }, 3000);
        
        incomingChannel.subscribe((channelStatus: string) => {
          clearTimeout(timeout);
          if (channelStatus === 'SUBSCRIBED') {
            console.log('[Calls] ✅ incoming-calls channel subscribed');
            resolve();
          } else if (channelStatus === 'CHANNEL_ERROR') {
            console.error('[Calls] ❌ incoming-calls channel error');
            resolve();
          }
        });
      });
      
      await incomingChannel.send({
        type: 'broadcast',
        event: 'incoming_call',
        payload: {
          callId,
          callLogId,
          phone: from,
          contactId: contact?.id,
          contactName: contact?.full_name || from,
          contactAvatar: contact?.avatar_url,
          channelId: config.channel_id,
          tenantId: config.tenant_id,
          mediaType: mediaType || 'audio',
          sdpOffer: session?.sdp || null,
          sdpType: sdpType || null,
          timestamp: timestamp.toISOString(),
        },
      });
      
      console.log('[Calls] 📡 Incoming call broadcast sent');
      await supabase.removeChannel(incomingChannel);
    }
    
    // Broadcast call state changes for active calls
    // Usar valores normalizados para comparação
    const shouldBroadcast = ['accepted', 'rejected', 'terminated', 'completed', 'failed'].includes(status) 
      || ['connect', 'terminate'].includes(event);
      
    if (shouldBroadcast) {
      console.log('[Calls] Broadcasting call state change:', { status, event, direction });
      
      // Include SDP answer for outbound calls when:
      // 1. status=accepted OU event=connect
      // 2. direction=business_initiated
      // 3. sdp_type=answer (normalizado)
      // 4. Existe SDP no payload
      const isOutboundAccepted = direction === 'business_initiated' 
        && (status === 'accepted' || event === 'connect')
        && sdpType === 'answer'
        && !!session?.sdp;
        
      if (isOutboundAccepted) {
        console.log('[Calls] ✅ Including SDP answer for outbound call, sdp length:', session.sdp.length);
        
        // PERSIST SDP to database for polling fallback
        const { error: sdpSaveError } = await supabase
          .from('call_logs')
          .update({ sdp_answer: session.sdp })
          .eq('whatsapp_call_id', callId);
          
        if (sdpSaveError) {
          console.error('[Calls] ❌ Error saving SDP answer to database:', sdpSaveError.message);
        } else {
          console.log('[Calls] ✅ SDP answer persisted to call_logs');
        }
      }
      
      // Mapear event para status se necessário (ex: connect -> accepted)
      const broadcastStatus = event === 'connect' ? 'accepted' : 
                             event === 'terminate' ? 'terminated' : 
                             status;
      
      // Subscribe to channel before sending to ensure reliable delivery
      const eventsChannel = supabase.channel('call-events');
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          console.warn('[Calls] call-events channel subscription timeout');
          resolve();
        }, 3000);
        
        eventsChannel.subscribe((subscribeStatus: string) => {
          clearTimeout(timeout);
          if (subscribeStatus === 'SUBSCRIBED') {
            console.log('[Calls] ✅ call-events channel subscribed');
            resolve();
          } else if (subscribeStatus === 'CHANNEL_ERROR') {
            console.error('[Calls] ❌ call-events channel error');
            resolve();
          }
        });
      });
      
      console.log('[Calls] 📡 Broadcasting SDP answer:', {
        callId,
        hasSdpAnswer: isOutboundAccepted,
        sdpLength: isOutboundAccepted ? session.sdp.length : 0,
        channelStatus: 'SUBSCRIBED'
      });
      
      await eventsChannel.send({
        type: 'broadcast',
        event: 'call_state_changed',
        payload: {
          callId,
          call_id: callId, // Include both for compatibility
          callLogId,
          status: broadcastStatus, // sempre em lowercase
          duration,
          timestamp: timestamp.toISOString(),
          // Include SDP answer for outbound calls when client accepts
          sdpAnswer: isOutboundAccepted ? session.sdp : undefined,
          sdpType: isOutboundAccepted ? sdpType : undefined,
        },
      });
      
      console.log('[Calls] 📡 Call state broadcast sent');
      await supabase.removeChannel(eventsChannel);
    }
  }
}

// Process reactions from Cloud API - update existing message reactions
async function processReaction(supabase: any, message: any, from: string, tenantId: string) {
  const reaction = message.reaction;
  if (!reaction) {
    console.log('[CloudAPI] No reaction data in message');
    return;
  }

  const emoji = reaction.emoji || '';
  const targetMessageId = reaction.message_id;

  if (!targetMessageId) {
    console.log('[CloudAPI] No target message_id for reaction');
    return;
  }

  // Find the original message by whatsapp_message_id
  const { data: targetMessage, error: findError } = await supabase
    .from('messages')
    .select('id, reactions, conversation_id, contact_id')
    .eq('whatsapp_message_id', targetMessageId)
    .eq('tenant_id', tenantId)
    .single();

  if (findError || !targetMessage) {
    console.log('[CloudAPI] Target message not found for reaction:', targetMessageId, findError?.message);
    return;
  }

  console.log('[CloudAPI] Found target message:', targetMessage.id, 'for reaction');

  // Get current reactions or initialize empty array
  let currentReactions: any[] = targetMessage.reactions || [];
  
  // Use contact_id as the user_id for reactions from contacts
  const reactionUserId = targetMessage.contact_id;
  const alreadyHadSameReaction = currentReactions.some(
    (r: any) => r.from_contact === true && r.user_id === reactionUserId && r.emoji === emoji
  );

  if (!emoji) {
    // Empty emoji = remove reaction from this user
    console.log('[CloudAPI] Removing reaction from user:', reactionUserId);
    currentReactions = currentReactions.filter(
      (r: any) => !(r.from_contact === true && r.user_id === reactionUserId)
    );
  } else {
    // Check if user already has a reaction
    const existingIndex = currentReactions.findIndex(
      (r: any) => r.from_contact === true && r.user_id === reactionUserId
    );

    const newReaction = {
      emoji,
      user_id: reactionUserId,
      from_contact: true,
      created_at: new Date().toISOString(),
    };

    if (existingIndex >= 0) {
      // Update existing reaction
      currentReactions[existingIndex] = newReaction;
      console.log('[CloudAPI] Updated existing reaction to:', emoji);
    } else {
      // Add new reaction
      currentReactions.push(newReaction);
      console.log('[CloudAPI] Added new reaction:', emoji);
    }
  }

  // Update the message with new reactions array
  const { error: updateError } = await supabase
    .from('messages')
    .update({ reactions: currentReactions })
    .eq('id', targetMessage.id);

  if (updateError) {
    console.error('[CloudAPI] ❌ Error updating reactions:', updateError.message);
  } else {
    console.log('[CloudAPI] ✅ Reactions updated successfully, total:', currentReactions.length);
    await bumpConversationForReaction(
      supabase,
      targetMessage.conversation_id,
      emoji,
      new Date(parseInt(message.timestamp) * 1000),
      alreadyHadSameReaction,
    );
  }
}

// Sobe a conversa na lista como mensagem recebida. Falha aqui nao desfaz a reacao ja gravada.
async function bumpConversationForReaction(
  supabase: any,
  conversationId: string | null,
  emoji: string,
  reactionTime: Date,
  alreadyHadSameReaction: boolean,
) {
  if (!conversationId) return;

  const { data: conversation, error: readError } = await supabase
    .from('conversations')
    .select('last_message_at')
    .eq('id', conversationId)
    .single();

  if (readError) {
    console.error('[CloudAPI] ❌ Error reading conversation for reaction:', conversationId, readError.message);
    return;
  }

  const conversationUpdate = buildReactionConversationUpdate({
    emoji,
    reactionTime,
    lastMessageAt: conversation?.last_message_at,
    alreadyHadSameReaction,
  });

  if (!conversationUpdate) {
    console.log('[CloudAPI] Reaction does not bump conversation:', conversationId);
    return;
  }

  const { error: bumpError } = await supabase
    .from('conversations')
    .update(conversationUpdate)
    .eq('id', conversationId);

  if (bumpError) {
    console.error('[CloudAPI] ❌ Error bumping conversation for reaction:', conversationId, bumpError.message);
    return;
  }

  const { error: unreadError } = await supabase.rpc('increment_unread', { conv_id: conversationId });
  if (unreadError) {
    console.error('[CloudAPI] ❌ Error incrementing unread for reaction:', conversationId, unreadError.message);
  }

  console.log('[CloudAPI] ✅ Conversation bumped by reaction:', conversationId);
}

// Helper function to update call permission status for a contact
async function updateCallPermissionStatus(
  supabase: any, 
  phone: string, 
  tenantId: string, 
  status: 'granted' | 'denied'
) {
  // Get phone variations to find the contact
  const digits = phone.replace(/\D/g, '');
  const variations: string[] = [digits];
  
  if (!digits.startsWith('55') && digits.length >= 10) {
    variations.push(`55${digits}`);
  }
  if (digits.startsWith('55')) {
    variations.push(digits.slice(2));
  }
  
  const hasCountry = digits.startsWith('55');
  const baseNumber = hasCountry ? digits.slice(2) : digits;
  const ddd = baseNumber.slice(0, 2);
  const rest = baseNumber.slice(2);
  
  if (rest.length === 9 && rest.startsWith('9')) {
    variations.push(`55${ddd}${rest.slice(1)}`);
    variations.push(`${ddd}${rest.slice(1)}`);
  }
  if (rest.length === 8) {
    variations.push(`55${ddd}9${rest}`);
    variations.push(`${ddd}9${rest}`);
  }
  
  const uniqueVariations = [...new Set(variations)];

  console.log('[CloudAPI] Updating call_permission_status to', status, 'for phone variations:', uniqueVariations);

  const { data, error } = await supabase
    .from('contacts')
    .update({ call_permission_status: status })
    .in('phone', uniqueVariations)
    .eq('tenant_id', tenantId)
    .select('id, phone');

  if (error) {
    console.error('[CloudAPI] Error updating call permission status:', error);
  } else {
    console.log('[CloudAPI] ✅ Call permission status updated for', data?.length || 0, 'contacts');
  }
}
