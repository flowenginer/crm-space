// =====================================================
// ZERNIO (WhatsApp API oficial via Zernio)
//
// O canal Zernio entra no CRM como canal oficial (type 'official') com uma
// linha em cloudapi_configs cujo phone_number_id começa com "zernio:".
// - Envio: cloudapi-send-message detecta o prefixo e manda pela API do Zernio.
// - Recebimento: zernio-webhook traduz os eventos do Zernio para o formato do
//   webhook da Meta e reaproveita o processamento do cloudapi-webhook.
//
// Este arquivo só tem lógica pura (sem Deno/Supabase) para poder ser testado.
// =====================================================

export const ZERNIO_API_URL = 'https://zernio.com/api/v1';
export const ZERNIO_PHONE_PREFIX = 'zernio:';

export const ZERNIO_WEBHOOK_EVENTS = [
  'message.received',
  'message.delivered',
  'message.read',
  'message.failed',
];

export function isZernioPhoneNumberId(phoneNumberId: string | null | undefined): boolean {
  return typeof phoneNumberId === 'string' && phoneNumberId.startsWith(ZERNIO_PHONE_PREFIX);
}

export function zernioPhoneNumberId(accountId: string): string {
  return `${ZERNIO_PHONE_PREFIX}${accountId}`;
}

export function digitsOnly(value: string | null | undefined): string {
  return (value || '').replace(/\D/g, '');
}

// Variações de um número brasileiro com e sem o 9º dígito (o WhatsApp às vezes manda sem).
export function brPhoneVariants(phone: string | null | undefined): string[] {
  let d = digitsOnly(phone);
  if (!d) return [];
  if (d.length <= 11) d = `55${d}`;
  const out = new Set<string>([d]);
  if (d.startsWith('55')) {
    const ddd = d.slice(2, 4);
    const rest = d.slice(4);
    if (rest.length === 9 && rest.startsWith('9')) out.add(`55${ddd}${rest.slice(1)}`);
    if (rest.length === 8) out.add(`55${ddd}9${rest}`);
  }
  return [...out];
}

// -----------------------------------------------------
// ENVIO
// -----------------------------------------------------
export type CrmMessageType = 'text' | 'image' | 'audio' | 'video' | 'document' | 'template';

export interface CrmSendPayload {
  type: CrmMessageType;
  content?: string;
  mediaUrl?: string;
  caption?: string;
  filename?: string;
  template?: {
    name: string;
    language: string | { code: string };
    components?: any[];
  };
}

export function templateLanguageCode(language: string | { code: string } | undefined): string {
  if (typeof language === 'string' && language) return language;
  if (language && typeof language === 'object' && typeof language.code === 'string') return language.code;
  return 'pt_BR';
}

// Parâmetros de texto do corpo do template, na ordem, para o campo templateParams.
export function templateBodyParams(components: any[] | undefined): string[] {
  const body = (components || []).find((c) => String(c?.type).toLowerCase() === 'body');
  return (body?.parameters || []).map((p: any) => String(p?.text ?? ''));
}

// Corpo de POST /inbox/conversations/{id}/messages (conversa já existe).
export function buildZernioMessageBody(accountId: string, payload: CrmSendPayload): Record<string, unknown> {
  const body: Record<string, unknown> = { accountId };
  switch (payload.type) {
    case 'text':
      body.message = payload.content || '';
      break;
    case 'image':
    case 'video':
    case 'audio':
    case 'document': {
      if (!payload.mediaUrl || !payload.mediaUrl.startsWith('http')) {
        throw new Error('Envio de mídia pelo Zernio precisa de uma URL pública (mediaUrl)');
      }
      body.attachmentUrl = payload.mediaUrl;
      body.attachmentType = payload.type === 'document' ? 'file' : payload.type;
      const text = payload.caption || (payload.type !== 'audio' ? payload.content : undefined);
      if (text && payload.type !== 'audio') body.message = text;
      if (payload.type === 'audio') body.voiceNote = true;
      if (payload.type === 'document' && payload.filename) body.filename = payload.filename;
      break;
    }
    case 'template': {
      if (!payload.template?.name) throw new Error('Template name is required for template messages');
      body.template = {
        name: payload.template.name,
        language: { code: templateLanguageCode(payload.template.language) },
        components: payload.template.components || [],
      };
      break;
    }
    default:
      throw new Error(`Unsupported message type: ${(payload as any).type}`);
  }
  return body;
}

// Corpo de POST /inbox/conversations (abre ou reaproveita a conversa com o número).
export function buildZernioCreateConversationBody(
  accountId: string,
  phone: string,
  payload: CrmSendPayload,
): Record<string, unknown> {
  const participantId = digitsOnly(phone);
  if (payload.type === 'template') {
    if (!payload.template?.name) throw new Error('Template name is required for template messages');
    return {
      accountId,
      participantId,
      templateName: payload.template.name,
      templateLanguage: templateLanguageCode(payload.template.language),
      templateParams: templateBodyParams(payload.template.components),
    };
  }
  const body = buildZernioMessageBody(accountId, payload);
  return { ...body, participantId };
}

// Extrai ids da resposta de envio do Zernio ({ success, data: { messageId, conversationId } }).
export function parseZernioSendResponse(json: any): { messageId?: string; conversationId?: string } {
  const data = json?.data ?? json ?? {};
  return {
    messageId: data.messageId ?? data.platformMessageId ?? data.id ?? data.message?.id,
    conversationId: data.conversationId ?? data.conversation?.id,
  };
}

// -----------------------------------------------------
// RECEBIMENTO: evento do Zernio -> "value" do webhook da Meta
// -----------------------------------------------------
const ATTACHMENT_TYPE_MAP: Record<string, string> = {
  image: 'image',
  photo: 'image',
  video: 'video',
  audio: 'audio',
  voice: 'audio',
  file: 'document',
  document: 'document',
  sticker: 'sticker',
};

function eventTimestampSeconds(event: any): string {
  const raw = event?.message?.createdAt || event?.message?.timestamp || event?.timestamp;
  const ms = raw ? Date.parse(raw) : NaN;
  return String(Math.floor((Number.isFinite(ms) ? ms : Date.now()) / 1000));
}

// Mídia recebida vem com link relativo e protegido (/api/v1/whatsapp/media/<id>?accountId=...).
// Devolve a URL completa e se ela precisa da chave do Zernio para baixar.
export function resolveZernioMediaUrl(url: string | null | undefined): { url: string; needsAuth: boolean } | null {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) {
    return { url, needsAuth: /^https?:\/\/([a-z0-9-]+\.)?zernio\.com\//i.test(url) };
  }
  const origin = new URL(ZERNIO_API_URL).origin;
  return { url: origin + (url.startsWith('/') ? url : `/${url}`), needsAuth: true };
}

export function zernioMessageIds(message: any): string[] {
  const ids = [message?.platformMessageId, message?.id, message?.messageId]
    .filter((v) => typeof v === 'string' && v.length > 0);
  return [...new Set(ids)];
}

// message.received -> value com messages/contacts. Retorna null se não for WhatsApp de entrada.
export function zernioReceivedToCloudApiValue(event: any, phoneNumberId: string): any | null {
  const message = event?.message;
  if (!message) return null;
  if (message.platform && message.platform !== 'whatsapp') return null;
  if (message.direction && message.direction !== 'incoming') return null;

  const from = digitsOnly(message.sender?.phoneNumber || message.sender?.id);
  if (!from) return null;

  const id = zernioMessageIds(message)[0] || `zernio_${Date.now()}`;
  const timestamp = eventTimestampSeconds(event);
  const text: string = message.text || '';
  const attachment = Array.isArray(message.attachments) ? message.attachments[0] : null;

  const metaMessage: Record<string, any> = { from, id, timestamp };
  const attType = attachment ? ATTACHMENT_TYPE_MAP[String(attachment.type || '').toLowerCase()] : undefined;

  if (attachment?.url && attType) {
    metaMessage.type = attType;
    const media: Record<string, any> = { link: attachment.url };
    if (attachment.mimeType || attachment.mime_type) media.mime_type = attachment.mimeType || attachment.mime_type;
    if (attType === 'document') media.filename = attachment.filename || attachment.name || text || 'documento';
    if (text && attType !== 'audio' && attType !== 'sticker') media.caption = text;
    metaMessage[attType] = media;
  } else {
    metaMessage.type = 'text';
    metaMessage.text = { body: text || (attachment ? '[Anexo]' : '') };
  }

  const referral = message.metadata?.referral || message.referral;
  if (referral) metaMessage.referral = referral;

  const replyTo = message.replyTo?.platformMessageId || message.replyTo?.id || message.metadata?.replyTo;
  if (typeof replyTo === 'string' && replyTo) metaMessage.context = { id: replyTo };

  return {
    messaging_product: 'whatsapp',
    metadata: { phone_number_id: phoneNumberId },
    contacts: [{ wa_id: from, profile: { name: message.sender?.name || from } }],
    messages: [metaMessage],
  };
}

const STATUS_EVENT_MAP: Record<string, string> = {
  'message.sent': 'sent',
  'message.delivered': 'delivered',
  'message.read': 'read',
  'message.failed': 'failed',
};

// message.delivered/read/failed -> value com statuses (um por id conhecido da mensagem).
export function zernioStatusToCloudApiValue(event: any, phoneNumberId: string): any | null {
  const status = STATUS_EVENT_MAP[event?.event];
  if (!status) return null;
  const ids = zernioMessageIds(event?.message);
  if (ids.length === 0) return null;
  const timestamp = eventTimestampSeconds(event);
  return {
    messaging_product: 'whatsapp',
    metadata: { phone_number_id: phoneNumberId },
    statuses: ids.map((id) => ({ id, status, timestamp })),
  };
}

// -----------------------------------------------------
// ASSINATURA (X-Zernio-Signature = HMAC-SHA256 hex do corpo bruto)
// -----------------------------------------------------
export async function computeZernioSignature(secret: string, rawBody: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyZernioSignature(secret: string, rawBody: string, signature: string | null): Promise<boolean> {
  if (!secret || !signature) return false;
  const expected = await computeZernioSignature(secret, rawBody);
  const got = signature.trim().toLowerCase();
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

// -----------------------------------------------------
// CONTAS (GET /accounts?platform=whatsapp)
// -----------------------------------------------------
export interface ZernioWhatsAppAccount {
  id: string;
  name: string;
  phone: string;
  isActive: boolean;
  wabaId?: string;
  phoneNumberId?: string;
  qualityRating?: string;
}

export function parseZernioAccounts(json: any): ZernioWhatsAppAccount[] {
  const list: any[] = Array.isArray(json?.accounts) ? json.accounts
    : Array.isArray(json?.data) ? json.data
    : Array.isArray(json) ? json : [];
  return list
    .filter((a) => !a?.platform || a.platform === 'whatsapp')
    .map((a) => ({
      id: String(a._id ?? a.id ?? a.accountId ?? ''),
      name: String(a.displayName ?? a.name ?? a.username ?? ''),
      phone: String(a.username ?? a.phoneNumber ?? a.metadata?.displayPhoneNumber ?? ''),
      isActive: a.isActive !== false,
      wabaId: a.metadata?.wabaId,
      phoneNumberId: a.metadata?.phoneNumberId,
      qualityRating: a.metadata?.qualityRating,
    }))
    .filter((a) => a.id);
}

// -----------------------------------------------------
// TEMPLATES (GET/POST /whatsapp/templates)
// -----------------------------------------------------
const TEMPLATE_STATUSES = ['APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED'];

// Status do Zernio/Meta -> status aceito pela tabela meta_message_templates.
export function normalizeZernioTemplateStatus(status: unknown): string {
  const s = String(status || '').toUpperCase();
  if (TEMPLATE_STATUSES.includes(s)) return s;
  if (s === 'IN_APPEAL') return 'PENDING';
  if (s === 'PENDING_DELETION' || s === 'DELETED') return 'DISABLED';
  return 'PENDING';
}

export interface ZernioTemplate {
  id: string;
  name: string;
  status: string;
  category: string;
  language: string;
  components: any[];
  quality_score?: { score: string };
  rejected_reason?: string;
}

export function parseZernioTemplates(json: any): ZernioTemplate[] {
  const list: any[] = Array.isArray(json?.templates) ? json.templates
    : Array.isArray(json?.data) ? json.data
    : Array.isArray(json) ? json : [];
  return list
    .filter((t) => t?.name && t?.language)
    .map((t) => ({
      id: String(t.id ?? t._id ?? ''),
      name: String(t.name),
      status: normalizeZernioTemplateStatus(t.status),
      category: String(t.category || 'UTILITY').toUpperCase(),
      language: String(t.language),
      components: Array.isArray(t.components) ? t.components : [],
      quality_score: t.quality_score,
      rejected_reason: t.rejected_reason ?? t.rejectedReason ?? undefined,
    }));
}

// Componentes no formato do CRM (HEADER/BODY/QUICK_REPLY) -> formato do Zernio (minúsculo).
export function zernioTemplateComponents(components: any[]): any[] {
  return (components || []).map((c) => {
    const out: Record<string, any> = { ...c };
    if (c?.type) out.type = String(c.type).toLowerCase();
    if (c?.format) out.format = String(c.format).toLowerCase();
    if (Array.isArray(c?.buttons)) {
      out.buttons = c.buttons.map((b: any) => ({ ...b, type: String(b?.type || '').toLowerCase() }));
    }
    return out;
  });
}
