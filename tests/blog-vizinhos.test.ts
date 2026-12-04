import { describe, expect, it } from 'vitest';
import { HUBS, vizinhos } from '../worker/blog.js';

const g = (slug: string, region_id: string) => ({ id: slug, slug, region_id });
const europa = ['amsterda', 'barcelona', 'londres', 'madri', 'paris', 'praga', 'roma'].map((s) => g(s, 'europa'));
const todos = [...europa, g('lisboa', 'portugal'), g('porto', 'portugal')];

describe('guias vizinhos em rodízio (links internos, Semrush 03/12/2026)', () => {
  it('pega os 3 seguintes da mesma região e dá a volta no fim da lista', () => {
    expect(vizinhos(todos, europa[0]!).map((x) => x.slug)).toEqual(['barcelona', 'londres', 'madri']);
    expect(vizinhos(todos, europa[6]!).map((x) => x.slug)).toEqual(['amsterda', 'barcelona', 'londres']);
  });
  it('todo guia da região recebe link de pelo menos um outro guia', () => {
    const recebem = new Set(europa.flatMap((p) => vizinhos(todos, p).map((x) => x.slug)));
    for (const p of europa) expect(recebem.has(p.slug)).toBe(true);
  });
  it('região pequena completa com outras regiões, sem repetir o próprio guia', () => {
    const r = vizinhos(todos, todos[7]!);
    expect(r.map((x) => x.slug)).toEqual(['porto', 'amsterda', 'barcelona']);
  });
  it('as páginas de região existem e não têm travessão', () => {
    expect(Object.keys(HUBS)).toEqual(['portugal', 'europa', 'america-do-sul']);
    for (const h of Object.values(HUBS)) {
      expect(JSON.stringify(h)).not.toContain('—');
      expect(h.titulo.length).toBeLessThanOrEqual(60);
    }
  });
});
