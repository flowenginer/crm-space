import { describe, it, expect } from 'vitest';
import {
  brPhoneVariants,
  buildZernioCreateConversationBody,
  buildZernioMessageBody,
  computeZernioSignature,
  isZernioPhoneNumberId,
  parseZernioAccounts,
  parseZernioSendResponse,
  verifyZernioSignature,
  zernioPhoneNumberId,
  zernioReceivedToCloudApiValue,
  zernioStatusToCloudApiValue,
  normalizeZernioTemplateStatus,
  parseZernioTemplates,
  zernioTemplateComponents,
} from '../zernio';

describe('zernio phone number id', () => {
  it('marks and detects Zernio channels', () => {
    expect(zernioPhoneNumberId('abc')).toBe('zernio:abc');
    expect(isZernioPhoneNumberId('zernio:abc')).toBe(true);
    expect(isZernioPhoneNumberId('1234567890')).toBe(false);
    expect(isZernioPhoneNumberId(null)).toBe(false);
  });
});

describe('brPhoneVariants', () => {
  it('adds country code and 9th digit variants', () => {
    expect(brPhoneVariants('(14) 99999-8888').sort()).toEqual(['5514999998888', '551499998888'].sort());
    expect(brPhoneVariants('551499998888').sort()).toEqual(['5514999998888', '551499998888'].sort());
    expect(brPhoneVariants('')).toEqual([]);
  });
});

describe('buildZernioMessageBody', () => {
  it('builds text', () => {
    expect(buildZernioMessageBody('acc', { type: 'text', content: 'oi' } as any)).toEqual({ accountId: 'acc', message: 'oi' });
  });

  it('builds document with filename and caption', () => {
    const body = buildZernioMessageBody('acc', {
      type: 'document', mediaUrl: 'https://x/a.pdf', caption: 'segue', filename: 'a.pdf',
    } as any);
    expect(body).toEqual({ accountId: 'acc', attachmentUrl: 'https://x/a.pdf', attachmentType: 'file', message: 'segue', filename: 'a.pdf' });
  });

  it('builds audio as voice note without text', () => {
    const body = buildZernioMessageBody('acc', { type: 'audio', mediaUrl: 'https://x/a.ogg', content: 'x' } as any);
    expect(body).toEqual({ accountId: 'acc', attachmentUrl: 'https://x/a.ogg', attachmentType: 'audio', voiceNote: true });
  });

  it('rejects media without public url', () => {
    expect(() => buildZernioMessageBody('acc', { type: 'image', mediaUrl: 'data:abc' } as any)).toThrow();
  });

  it('builds template', () => {
    const body = buildZernioMessageBody('acc', {
      type: 'template', template: { name: 'boas_vindas', language: { code: 'pt_BR' }, components: [] },
    } as any);
    expect(body.template).toEqual({ name: 'boas_vindas', language: { code: 'pt_BR' }, components: [] });
  });
});

describe('buildZernioCreateConversationBody', () => {
  it('uses templateName/templateParams for templates', () => {
    const body = buildZernioCreateConversationBody('acc', '+55 14 99999-8888', {
      type: 'template',
      template: {
        name: 'lembrete',
        language: 'pt_BR',
        components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ana' }] }],
      },
    } as any);
    expect(body).toMatchObject({ accountId: 'acc', participantId: '5514999998888', templateName: 'lembrete', templateLanguage: 'pt_BR' });
    expect(body.templateParams).toEqual(['Ana']);
  });

  it('adds participantId for text', () => {
    expect(buildZernioCreateConversationBody('acc', '5514999998888', { type: 'text', content: 'oi' } as any))
      .toEqual({ accountId: 'acc', message: 'oi', participantId: '5514999998888' });
  });
});

describe('parseZernioSendResponse', () => {
  it('reads data envelope', () => {
    expect(parseZernioSendResponse({ success: true, data: { messageId: 'wamid.1', conversationId: 'c1' } }))
      .toEqual({ messageId: 'wamid.1', conversationId: 'c1' });
  });
});

describe('zernioReceivedToCloudApiValue', () => {
  const base = {
    event: 'message.received',
    timestamp: '2026-12-08T12:00:00.000Z',
    message: {
      id: 'm1', platformMessageId: 'wamid.abc', platform: 'whatsapp', direction: 'incoming',
      text: 'Olá', sender: { id: '5514999998888', name: 'Ana', phoneNumber: '+5514999998888' },
    },
  };

  it('converts text message', () => {
    const v = zernioReceivedToCloudApiValue(base, 'zernio:acc');
    expect(v.metadata.phone_number_id).toBe('zernio:acc');
    expect(v.contacts[0]).toEqual({ wa_id: '5514999998888', profile: { name: 'Ana' } });
    expect(v.messages[0]).toMatchObject({ from: '5514999998888', id: 'wamid.abc', type: 'text', text: { body: 'Olá' } });
    expect(v.messages[0].timestamp).toBe(String(Date.parse('2026-12-08T12:00:00.000Z') / 1000));
  });

  it('converts image attachment with caption as link', () => {
    const v = zernioReceivedToCloudApiValue({
      ...base,
      message: { ...base.message, attachments: [{ type: 'image', url: 'https://cdn/x.jpg', mimeType: 'image/jpeg' }] },
    }, 'zernio:acc');
    expect(v.messages[0].type).toBe('image');
    expect(v.messages[0].image).toEqual({ link: 'https://cdn/x.jpg', mime_type: 'image/jpeg', caption: 'Olá' });
  });

  it('ignores outgoing and non-whatsapp messages', () => {
    expect(zernioReceivedToCloudApiValue({ ...base, message: { ...base.message, direction: 'outgoing' } }, 'z')).toBeNull();
    expect(zernioReceivedToCloudApiValue({ ...base, message: { ...base.message, platform: 'instagram' } }, 'z')).toBeNull();
  });
});

describe('zernioStatusToCloudApiValue', () => {
  it('maps delivered/read/failed to statuses for every id', () => {
    const v = zernioStatusToCloudApiValue({ event: 'message.read', message: { id: 'm1', platformMessageId: 'wamid.abc' } }, 'z');
    expect(v.statuses.map((s: any) => [s.id, s.status])).toEqual([['wamid.abc', 'read'], ['m1', 'read']]);
    expect(zernioStatusToCloudApiValue({ event: 'message.received', message: { id: 'm1' } }, 'z')).toBeNull();
  });
});

describe('signature', () => {
  it('verifies HMAC-SHA256 hex and rejects tampering', async () => {
    const sig = await computeZernioSignature('segredo', '{"a":1}');
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyZernioSignature('segredo', '{"a":1}', sig)).toBe(true);
    expect(await verifyZernioSignature('segredo', '{"a":2}', sig)).toBe(false);
    expect(await verifyZernioSignature('segredo', '{"a":1}', null)).toBe(false);
  });
});

describe('parseZernioAccounts', () => {
  it('keeps only whatsapp accounts', () => {
    const list = parseZernioAccounts({
      accounts: [
        { _id: 'a1', platform: 'whatsapp', displayName: 'Master', username: '+5514999998888', metadata: { qualityRating: 'GREEN' } },
        { _id: 'a2', platform: 'instagram', displayName: 'IG' },
      ],
    });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'a1', name: 'Master', phone: '+5514999998888', isActive: true, qualityRating: 'GREEN' });
  });
});

describe('templates', () => {
  it('parses the Zernio template list and normalizes status', () => {
    const list = parseZernioTemplates({
      success: true,
      templates: [
        { id: '1', name: 'confirmacao', status: 'PENDING', category: 'UTILITY', language: 'pt_BR', components: [{ type: 'BODY', text: 'Oi {{1}}' }] },
        { id: '2', name: 'antigo', status: 'IN_APPEAL', category: 'marketing', language: 'pt_BR' },
        { id: '3', name: 'sumindo', status: 'PENDING_DELETION', category: 'UTILITY', language: 'en' },
      ],
    });
    expect(list.map((t) => [t.name, t.status, t.category])).toEqual([
      ['confirmacao', 'PENDING', 'UTILITY'],
      ['antigo', 'PENDING', 'MARKETING'],
      ['sumindo', 'DISABLED', 'UTILITY'],
    ]);
    expect(normalizeZernioTemplateStatus('approved')).toBe('APPROVED');
  });

  it('lowercases component, format and button types for Zernio', () => {
    expect(zernioTemplateComponents([
      { type: 'HEADER', format: 'TEXT', text: 'Oi' },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Sim' }] },
    ])).toEqual([
      { type: 'header', format: 'text', text: 'Oi' },
      { type: 'buttons', buttons: [{ type: 'quick_reply', text: 'Sim' }] },
    ]);
  });
});
