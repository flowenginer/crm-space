import { describe, it, expect } from 'vitest';
import {
  normalizeTemplateParams,
  renderTemplateText,
  insideServiceWindow,
  phoneSuffix,
} from '../oficial-envio';

describe('normalizeTemplateParams', () => {
  it('troca vazio pelo texto padrão e limpa espaços', () => {
    expect(normalizeTemplateParams(['  João ', '', null, 'a\n b'])).toEqual(['João', 'Não informado', 'Não informado', 'a b']);
  });
  it('devolve lista vazia quando não é array', () => {
    expect(normalizeTemplateParams(undefined)).toEqual([]);
  });
});

describe('renderTemplateText', () => {
  it('preenche header, body e footer', () => {
    const comps = [
      { type: 'HEADER', format: 'TEXT', text: 'Cadastro recebido' },
      { type: 'BODY', text: 'Olá, {{1}}! Idade: {{2}}' },
      { type: 'FOOTER', text: 'Emprega Mais' },
      { type: 'BUTTONS', buttons: [] },
    ];
    expect(renderTemplateText(comps, ['Ana', '18 anos'])).toBe('*Cadastro recebido*\n\nOlá, Ana! Idade: 18 anos\n\n_Emprega Mais_');
  });
  it('ignora header de mídia', () => {
    expect(renderTemplateText([{ type: 'header', format: 'IMAGE' }, { type: 'body', text: 'Oi' }], [])).toBe('Oi');
  });
});

describe('insideServiceWindow', () => {
  const now = new Date('2026-12-09T12:00:00Z').getTime();
  it('dentro de 24 h', () => {
    expect(insideServiceWindow('2026-12-09T01:00:00Z', now)).toBe(true);
  });
  it('fora de 24 h ou no limite', () => {
    expect(insideServiceWindow('2026-12-08T12:05:00Z', now)).toBe(false);
    expect(insideServiceWindow('2026-12-07T12:00:00Z', now)).toBe(false);
  });
  it('sem data', () => {
    expect(insideServiceWindow(null, now)).toBe(false);
    expect(insideServiceWindow('lixo', now)).toBe(false);
  });
});

it('phoneSuffix pega os 8 últimos dígitos', () => {
  expect(phoneSuffix('+55 (21) 99876-5432')).toBe('98765432');
});
