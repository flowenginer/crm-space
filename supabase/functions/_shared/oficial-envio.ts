// Regras puras do envio pelo canal oficial a partir do n8n (whatsapp-oficial-envio).
// Ficam separadas para dar para testar sem Supabase nem Zernio.

// A Meta recusa parâmetro vazio no template, então todo valor vazio vira um texto padrão.
export function normalizeTemplateParams(params: unknown, fallback = 'Não informado'): string[] {
  if (!Array.isArray(params)) return [];
  return params.map((p) => {
    const v = String(p ?? '').replace(/\s+/g, ' ').trim();
    return v || fallback;
  });
}

// Monta o texto que fica salvo na conversa do CRM, trocando {{1}}, {{2}}... pelos valores.
export function renderTemplateText(components: any[] | null | undefined, params: string[]): string {
  const list = Array.isArray(components) ? components : [];
  const find = (type: string) => list.find((c) => String(c?.type || '').toUpperCase() === type);
  const fill = (text: string) =>
    text.replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, n) => params[Number(n) - 1] ?? '');
  const parts: string[] = [];
  const header = find('HEADER');
  if (header?.text && String(header.format || 'TEXT').toUpperCase() === 'TEXT') parts.push(`*${fill(header.text)}*`);
  const body = find('BODY');
  if (body?.text) parts.push(fill(body.text));
  const footer = find('FOOTER');
  if (footer?.text) parts.push(`_${footer.text}_`);
  return parts.join('\n\n');
}

// Fora da janela de 24 h desde a última mensagem do cliente, a Meta só aceita template.
// Deixa uma folga de 10 minutos para não arriscar envio no limite.
export function insideServiceWindow(lastClientMessageAt: string | null | undefined, now = Date.now()): boolean {
  if (!lastClientMessageAt) return false;
  const t = new Date(lastClientMessageAt).getTime();
  if (Number.isNaN(t)) return false;
  return now - t < 24 * 60 * 60 * 1000 - 10 * 60 * 1000;
}

export function phoneSuffix(phone: string | null | undefined): string {
  return String(phone ?? '').replace(/\D/g, '').slice(-8);
}
