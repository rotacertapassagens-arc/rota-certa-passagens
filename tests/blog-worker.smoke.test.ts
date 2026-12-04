/**
 * Guias de viagem (blog) editáveis no painel: Worker real + D1 local isolado, no mesmo molde de
 * tests/worker-d1.smoke.test.ts (wrangler unstable_dev, migrations aplicadas do zero num diretório
 * temporário, nenhum acesso à Cloudflare de verdade).
 *
 * Cobre: páginas públicas montadas do D1 (índice, post, 404, sitemap), bloqueio do editor para quem
 * não é master, criação de região, upload de foto (e recusa de arquivo que não é imagem), rascunho
 * invisível ao público, pré-visualização só para master, publicação com capa obrigatória, texto
 * escapado (nada de HTML/JS vindo do editor), destaque único, tirar do ar e excluir.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unstable_dev, type Unstable_DevWorker } from 'wrangler';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const WRANGLER_BIN = join(REPO_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const VARS = {
  TOKEN_PEPPER: 'blog-smoke-token-pepper-at-least-32-characters',
  RATE_LIMIT_SECRET: 'blog-smoke-rate-limit-secret-32-characters-long',
  RESEND_API_KEY: 'unused-in-capture-mode',
  MASTER_BOOTSTRAP_TOKEN: 'blog-smoke-bootstrap-token-long-enough-0000',
  EMAIL_MODE: 'capture',
};
const ORIGIN = 'https://rotacertapassagens.com';

function runWrangler(args: string[]) {
  try {
    return execFileSync(process.execPath, [WRANGLER_BIN, ...args], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    throw new Error(`wrangler ${args.join(' ')} failed.\nstdout: ${(error as { stdout?: string }).stdout ?? ''}\nstderr: ${(error as { stderr?: string }).stderr ?? ''}`);
  }
}
function d1Query<T = Record<string, unknown>>(persistTo: string, sql: string): T[] {
  const output = runWrangler(['d1', 'execute', 'DB', '--local', '--persist-to', persistTo, '--config', 'wrangler.jsonc', '--json', '--command', sql]);
  return (JSON.parse(output) as Array<{ results: T[] }>)[0]?.results ?? [];
}
/** Mesmo truque do smoke test principal: grava um código conhecido no convite master (o hash é de mão única). */
async function knownInviteCode(persistTo: string, email: string, code: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(VARS.TOKEN_PEPPER), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const hash = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(code)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  runWrangler(['d1', 'execute', 'DB', '--local', '--persist-to', persistTo, '--config', 'wrangler.jsonc', '--json', '--command',
    `UPDATE account_tokens SET token_hash='${hash}' WHERE id=(SELECT t.id FROM account_tokens t JOIN users u ON u.id=t.user_id WHERE u.email='${email}' AND t.purpose='master_invite' AND t.used_at IS NULL ORDER BY t.created_at DESC LIMIT 1)`]);
  return code;
}

/** Monta um corpo multipart na mão: o fetch do unstable_dev não serializa o FormData nativo do Node. */
function multipart(fields: Record<string, string | { filename: string; type: string; bytes: Uint8Array }>) {
  const boundary = `----rotacerta${Math.random().toString(16).slice(2)}`;
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const CRLF = '\r\n';
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value === 'string') {
      chunks.push(enc.encode(`--${boundary}${CRLF}Content-Disposition: form-data; name="${name}"${CRLF}${CRLF}${value}${CRLF}`));
      continue;
    }
    chunks.push(
      enc.encode(`--${boundary}${CRLF}Content-Disposition: form-data; name="${name}"; filename="${value.filename}"${CRLF}Content-Type: ${value.type}${CRLF}${CRLF}`),
      value.bytes,
      enc.encode(CRLF),
    );
  }
  chunks.push(enc.encode(`--${boundary}--${CRLF}`));
  const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) { body.set(c, offset); offset += c.length; }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

interface FetchResponseLike { headers: { getSetCookie?: () => string[] } }
class CookieJar {
  private cookies = new Map<string, string>();
  absorb(response: FetchResponseLike) {
    const lines = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
    for (const line of lines) {
      const [pair] = line.split(';');
      const [name, ...rest] = pair!.split('=');
      if (name) this.cookies.set(name.trim(), rest.join('='));
    }
  }
  cookieHeader() { return [...this.cookies.entries()].map(([n, v]) => `${n}=${v}`).join('; '); }
  csrf() { return this.cookies.get('rc_csrf') ?? ''; }
  json() { return { 'content-type': 'application/json', cookie: this.cookieHeader(), 'x-csrf-token': this.csrf(), origin: ORIGIN }; }
  bare() { return { cookie: this.cookieHeader(), 'x-csrf-token': this.csrf(), origin: ORIGIN }; }
}

describe('Guias de viagem (blog) no painel: Worker + D1 local', () => {
  let persistTo: string;
  let worker: Unstable_DevWorker;

  beforeAll(async () => {
    persistTo = mkdtempSync(join(tmpdir(), 'rota-certa-blog-smoke-'));
    runWrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persistTo, '--config', 'wrangler.jsonc']);
    worker = await unstable_dev('worker/index.ts', { config: 'wrangler.jsonc', local: true, persistTo, vars: VARS, logLevel: 'error', experimental: { disableExperimentalWarning: true } });
  }, 60_000);

  afterAll(async () => {
    if (worker) await worker.stop();
    if (persistTo) rmSync(persistTo, { recursive: true, force: true });
  });

  it('publica, protege e edita os guias de ponta a ponta', async () => {
    // --- páginas públicas montadas a partir da carga inicial ---------------------------------
    const indice = await worker.fetch('/blog/');
    expect(indice.status).toBe(200);
    expect(indice.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(indice.headers.get('x-frame-options')).toBe('DENY');
    const indiceHtml = await indice.text();
    for (const titulo of ['Roma em 4 dias', 'Paris na primeira viagem', 'Istambul entre dois continentes', 'Albânia', 'Lisboa em 3 dias', 'Voltar ao Brasil nas férias']) expect(indiceHtml).toContain(titulo);
    expect(indiceHtml).toContain('data-regiao="europa"');
    expect(indiceHtml).toContain('pc-featured');
    expect((await worker.fetch('/blog', { redirect: 'manual' })).status).toBe(301);

    // guias repetidos (migration 0058): o antigo responde 301 para o guia completo, mantendo a query
    const roma = await worker.fetch('/blog/roma-em-4-dias?utm_source=ig', { redirect: 'manual' });
    expect(roma.status).toBe(301);
    expect(roma.headers.get('location')).toBe('/blog/roma-em-3-dias?utm_source=ig');
    expect((await worker.fetch('/blog/lisboa-em-3-dias', { redirect: 'manual' })).headers.get('location')).toBe('/blog/guia-lisboa-em-3-dias');
    expect((await worker.fetch('/blog/paris-primeira-viagem', { redirect: 'manual' })).headers.get('location')).toBe('/blog/paris-em-4-dias');
    expect((await worker.fetch('/blog/voltar-ao-brasil-nas-ferias').then((r) => r.text()))).toContain('Vai voltar ao Brasil?');

    // guia monetizado de Roma: entra como rascunho (invisível) e o endereço curto já aponta para ele
    expect((await worker.fetch('/blog/roma-em-3-dias')).status).toBe(404);
    expect(indiceHtml).not.toContain('Roma em 3 dias');
    const curto = await worker.fetch('/guia/roma?utm_source=tiktok', { redirect: 'manual' });
    expect(curto.status).toBe(302);
    expect(curto.headers.get('location')).toBe('/blog/roma-em-3-dias?utm_source=tiktok');
    expect((await worker.fetch('/guia/naoexiste', { redirect: 'manual' })).status).toBe(404);
    // guia de Punta Cana (migration 0033): também rascunho invisível, com atalho /guia/puntacana
    expect((await worker.fetch('/blog/punta-cana-praias-e-passeios')).status).toBe(404);
    expect(indiceHtml).not.toContain('Punta Cana em 5 dias');
    const curtoPunta = await worker.fetch('/guia/puntacana?utm_source=tiktok&utm_campaign=d04', { redirect: 'manual' });
    expect(curtoPunta.status).toBe(302);
    expect(curtoPunta.headers.get('location')).toBe('/blog/punta-cana-praias-e-passeios?utm_source=tiktok&utm_campaign=d04');
    // guia Escala em Istambul (migration 0042): rascunho invisível, com atalho /guia/escala e PDF no ar
    expect((await worker.fetch('/blog/escala-em-istambul')).status).toBe(404);
    expect(indiceHtml).not.toContain('Escala em Istambul');
    const curtoEscala = await worker.fetch('/guia/escala?utm_source=instagram&utm_campaign=d12', { redirect: 'manual' });
    expect(curtoEscala.status).toBe(302);
    expect(curtoEscala.headers.get('location')).toBe('/blog/escala-em-istambul?utm_source=instagram&utm_campaign=d12');
    const pdfEscala = await worker.fetch('/guias/escala-em-istambul.pdf');
    expect(pdfEscala.status).toBe(200);
    expect(pdfEscala.headers.get('content-type')).toContain('pdf');
    // guias do Lote 3 (migrations 0043 a 0047): rascunhos invisíveis, com atalho /guia/<chave> e PDF no ar
    for (const [chave, slug, titulo] of [
      ['cartagena', 'cartagena-em-4-dias', 'Cartagena em 4 dias'], ['praga', 'praga-em-4-dias', 'Praga em 4 dias'],
      ['miami', 'miami-em-4-dias', 'Miami em 4 dias'], ['atacama', 'atacama-em-4-dias', 'Atacama em 4 dias'],
      ['barcelona', 'barcelona-em-4-dias', 'Barcelona em 4 dias'],
    ] as const) {
      expect((await worker.fetch(`/blog/${slug}`)).status).toBe(404);
      expect(indiceHtml).not.toContain(titulo);
      const curto = await worker.fetch(`/guia/${chave}?utm_source=instagram&utm_campaign=lote3`, { redirect: 'manual' });
      expect(curto.status).toBe(302);
      expect(curto.headers.get('location')).toBe(`/blog/${slug}?utm_source=instagram&utm_campaign=lote3`);
      const pdfLote3 = await worker.fetch(`/guias/${slug}.pdf`);
      expect(pdfLote3.status).toBe(200);
      expect(pdfLote3.headers.get('content-type')).toContain('pdf');
    }
    // guias do Lote 4 (migrations 0048 a 0052): rascunhos invisíveis, com atalho /guia/<chave> e PDF no ar
    for (const [chave, slug, titulo] of [
      ['cancun', 'cancun-em-4-dias', 'Cancún em 4 dias'], ['amsterda', 'amsterda-em-4-dias', 'Amsterdã em 4 dias'],
      ['montevideu', 'montevideu-em-3-dias', 'Montevidéu em 3 dias'], ['dubai', 'dubai-em-4-dias', 'Dubai em 4 dias'],
      ['porto', 'porto-em-3-dias', 'Porto em 3 dias'],
    ] as const) {
      expect((await worker.fetch(`/blog/${slug}`)).status).toBe(404);
      expect(indiceHtml).not.toContain(titulo);
      const curto = await worker.fetch(`/guia/${chave}?utm_source=instagram&utm_campaign=lote4`, { redirect: 'manual' });
      expect(curto.status).toBe(302);
      expect(curto.headers.get('location')).toBe(`/blog/${slug}?utm_source=instagram&utm_campaign=lote4`);
      const pdfLote4 = await worker.fetch(`/guias/${slug}.pdf`);
      expect(pdfLote4.status).toBe(200);
      expect(pdfLote4.headers.get('content-type')).toContain('pdf');
    }
    // guias do Lote 5 (migrations 0053 a 0057, todos em portugal): rascunhos invisíveis, com atalho /guia/<chave> e PDF no ar
    for (const [chave, slug, titulo] of [
      ['sintra', 'sintra-em-4-dias', 'Sintra em 4 dias'], ['evora', 'evora-em-3-dias', 'Évora em 3 dias'],
      ['aveiro', 'aveiro-em-3-dias', 'Aveiro em 3 dias'], ['faro', 'faro-em-3-dias', 'Faro em 3 dias'],
      ['fatima', 'fatima-em-3-dias', 'Fátima em 3 dias'],
    ] as const) {
      expect((await worker.fetch(`/blog/${slug}`)).status).toBe(404);
      expect(indiceHtml).not.toContain(titulo);
      const curto = await worker.fetch(`/guia/${chave}?utm_source=instagram&utm_campaign=lote5`, { redirect: 'manual' });
      expect(curto.status).toBe(302);
      expect(curto.headers.get('location')).toBe(`/blog/${slug}?utm_source=instagram&utm_campaign=lote5`);
      const pdfLote5 = await worker.fetch(`/guias/${slug}.pdf`);
      expect(pdfLote5.status).toBe(200);
      expect(pdfLote5.headers.get('content-type')).toContain('pdf');
    }
    const pdf = await worker.fetch('/guias/roma-em-3-dias.pdf');
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toContain('pdf');

    const inexistente = await worker.fetch('/blog/nao-existe');
    expect(inexistente.status).toBe(404);
    expect(await inexistente.text()).toContain('Não encontramos este');

    const sitemap = await worker.fetch('/sitemap.xml');
    expect(sitemap.status).toBe(200);
    const sitemapXml = await sitemap.text();
    expect(sitemapXml).not.toContain('https://rotacertapassagens.com/blog/roma-em-4-dias');
    expect(sitemapXml).toContain('https://rotacertapassagens.com/parceiros');
    expect(sitemapXml).toContain('https://rotacertapassagens.com/blog/europa');
    expect(sitemapXml).not.toContain('https://rotacertapassagens.com/proposta-voo');

    // --- categoria "Dicas de viagem" (migrations 0036 e 0037): 5 artigos já publicados -----------------
    expect(indiceHtml).toContain('data-regiao="dicas-de-viagem"'); // cartões e botão do filtro
    expect(indiceHtml).toContain('>Dicas de viagem</button>');
    const dicas = ['milhas-sem-misterio', 'promocao-e-real', 'erros-ao-comprar-passagem', 'modelo-de-roteiro', 'checklist-antes-de-viajar'];
    for (const slugDica of dicas) {
      expect(indiceHtml).toContain(`href="/blog/${slugDica}"`);
      expect(sitemapXml).toContain(`https://rotacertapassagens.com/blog/${slugDica}`);
      const pagina = await worker.fetch(`/blog/${slugDica}`);
      expect(pagina.status, slugDica).toBe(200);
      const html = await pagina.text();
      expect(html).toContain('<a href="/blog/#dicas-de-viagem">Dicas de viagem</a>'); // trilha de navegação
      expect(html).toContain(`href="/guias/${slugDica}.pdf?utm_source=rotacerta`); // botão do PDF no topo
      expect(html).toContain('class="cta-pdf cta-pdf-topo"');
      expect(html).toContain('href="https://ig.me/m/rotacerta.passagens?utm_source=rotacerta'); // convite ao Direct
      expect(html).toContain('<h2>Não verificado</h2>');
      expect(html.match(/<figure class="foto-cred"><img src="\/assets\/blog\/[a-z0-9-]+\.jpg"[^>]* width="1000" height="667" loading="lazy"/g)!.length).toBeGreaterThanOrEqual(4);
      expect(html).toMatch(new RegExp(`<meta property="og:image" content="${ORIGIN}/assets/blog/${slugDica}\\.jpg">`));
      expect(html).not.toMatch(/—|–|R\$/);
    }

    // --- o editor é só para master --------------------------------------------------------
    expect((await worker.fetch('/api/admin/blog')).status).toBe(401);
    expect((await worker.fetch('/api/admin/blog/posts', { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: '{}' })).status).toBe(401);

    const email = 'blog-master@example.com';
    const convite = await worker.fetch('/api/admin/bootstrap/master-invites', {
      method: 'POST', headers: { authorization: `Bearer ${VARS.MASTER_BOOTSTRAP_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ email, name: 'Master Blog' }),
    });
    expect(convite.status).toBe(201);
    const code = await knownInviteCode(persistTo, email, '313131');
    const senha = 'SenhaMasterBlog123';
    expect((await worker.fetch('/api/admin/master-invites/accept', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, code, password: senha }) })).status).toBe(200);
    const login = await worker.fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: senha }) });
    expect(login.status).toBe(200);
    const jar = new CookieJar();
    jar.absorb(login);

    const lista = await worker.fetch('/api/admin/blog', { headers: { cookie: jar.cookieHeader() } });
    expect(lista.status).toBe(200);
    const listaJson = await lista.json() as { posts: unknown[]; regions: Array<{ id: string }> };
    expect(listaJson.posts).toHaveLength(38); // 6 publicados + os rascunhos dos 27 guias (0024, 0026 a 0035, Escala em Istambul 0042, Lote 3 0043 a 0047, Lote 4 0048 a 0052 e Lote 5 0053 a 0057) + 5 artigos de "Dicas de viagem" (0037)
    // regiões novas das migrations dos guias (América do Sul 4, Américas 5, Caribe 6, Oriente Médio 7 no Dubai); "Dicas de viagem" (0036) vai para o fim na 0038
    expect(listaJson.regions.map((r) => r.id)).toEqual(['brasil', 'portugal', 'europa', 'america-do-sul', 'americas', 'caribe', 'oriente-medio', 'dicas-de-viagem']);

    // sem o token CSRF a alteração é recusada
    const semCsrf = await worker.fetch('/api/admin/blog/regions', { method: 'POST', headers: { 'content-type': 'application/json', cookie: jar.cookieHeader(), origin: ORIGIN }, body: JSON.stringify({ name: 'Ásia' }) });
    expect(semCsrf.status).toBe(401);

    const regiao = await worker.fetch('/api/admin/blog/regions', { method: 'POST', headers: jar.json(), body: JSON.stringify({ name: 'Ásia' }) });
    expect(regiao.status).toBe(201);
    expect((await regiao.json() as { region: { id: string } }).region.id).toBe('asia');

    // --- fotos -------------------------------------------------------------------------------
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(300).fill(7)]);
    const form = multipart({ g: { filename: 'g.jpg', type: 'image/jpeg', bytes: jpeg }, m: { filename: 'm.jpg', type: 'image/jpeg', bytes: jpeg.slice(0, 120) }, w: '1600', h: '1000', wm: '900', hm: '563' });
    const upload = await worker.fetch('/api/admin/blog/media', { method: 'POST', headers: { ...jar.bare(), 'content-type': form.contentType }, body: form.body });
    expect(upload.status, await upload.clone().text()).toBe(201);
    const foto = await upload.json() as { id: string; src: string; small: string };
    expect(foto.src).toBe(`/media/blog/${foto.id}/g`);
    const servida = await worker.fetch(foto.src);
    expect(servida.status).toBe(200);
    expect(servida.headers.get('content-type')).toBe('image/jpeg');
    expect(servida.headers.get('cache-control')).toContain('immutable');
    expect(new Uint8Array(await servida.arrayBuffer())).toEqual(jpeg);

    const svg = new TextEncoder().encode('<svg onload=alert(1)>');
    const falsa = multipart({ g: { filename: 'g.jpg', type: 'image/jpeg', bytes: svg }, m: { filename: 'm.jpg', type: 'image/jpeg', bytes: svg }, w: '10', h: '10', wm: '10', hm: '10' });
    expect((await worker.fetch('/api/admin/blog/media', { method: 'POST', headers: { ...jar.bare(), 'content-type': falsa.contentType }, body: falsa.body })).status).toBe(415);

    // --- rascunho, pré-visualização e publicação ----------------------------------------------
    const novo = {
      title: 'Tóquio <script>alert(1)</script> em 5 dias', titleHighlight: 'em 5 dias', summary: 'Um roteiro de teste para Tóquio.', regionId: 'asia', destination: 'Tóquio',
      featured: true,
      body: [
        { t: 'p', text: 'Texto com **negrito**, [link bom](https://example.com) e [link ruim](javascript:alert(1)).' },
        { t: 'h', label: 'Dia 1', text: 'Shibuya' },
        { t: 'img', src: foto.src, small: foto.small, alt: 'Cruzamento de Shibuya', caption: 'Legenda <b>sem HTML</b>', w: 1600, h: 1000 },
        { t: 'tip', title: 'Dicas práticas', items: ['Compre o cartão de transporte.'] },
      ],
    };
    const criado = await worker.fetch('/api/admin/blog/posts', { method: 'POST', headers: jar.json(), body: JSON.stringify(novo) });
    expect(criado.status, await criado.clone().text()).toBe(201);
    const { id, slug } = await criado.json() as { id: string; slug: string };
    expect(slug).toBe('toquio-script-alert-1-script-em-5-dias');
    expect((await worker.fetch(`/blog/${slug}`)).status).toBe(404); // rascunho não aparece
    expect((await worker.fetch(`/blog/preview/${id}`)).status).toBe(404); // pré-visualização só para master
    const previa = await worker.fetch(`/blog/preview/${id}`, { headers: { cookie: jar.cookieHeader() } });
    expect(previa.status).toBe(200);
    expect(previa.headers.get('x-robots-tag')).toContain('noindex');
    expect(await previa.text()).toContain('ainda não está publicado');

    const semCapa = await worker.fetch(`/api/admin/blog/posts/${id}/publish`, { method: 'POST', headers: jar.json() });
    expect(semCapa.status).toBe(422);
    expect((await semCapa.json() as { missing: string[] }).missing).toContain('coverUrl');

    const comCapa = await worker.fetch(`/api/admin/blog/posts/${id}`, { method: 'PUT', headers: jar.json(), body: JSON.stringify({ ...novo, coverUrl: foto.src, coverUrlSmall: foto.small, coverAlt: 'Tóquio à noite' }) });
    expect(comCapa.status, await comCapa.clone().text()).toBe(200);
    expect((await worker.fetch(`/api/admin/blog/posts/${id}/publish`, { method: 'POST', headers: jar.json() })).status).toBe(200);

    const publicado = await worker.fetch(`/blog/${slug}`);
    expect(publicado.status).toBe(200);
    const html = await publicado.text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<strong>negrito</strong>');
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener">link bom</a>');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('Legenda &lt;b&gt;sem HTML&lt;/b&gt;');
    expect(html).toContain(`srcset="${foto.small} 900w, ${foto.src} 1600w"`);
    expect(html).toContain('href="/proposta-voo?destino=T%C3%B3quio"');

    const indiceNovo = await worker.fetch('/blog/').then((r) => r.text());
    expect(indiceNovo).toContain('data-regiao="asia"');
    const destaques = d1Query<{ n: number }>(persistTo, 'SELECT COUNT(*) AS n FROM blog_posts WHERE featured=1');
    expect(destaques[0]?.n).toBe(1); // o destaque novo tirou o antigo
    expect(await worker.fetch('/sitemap.xml').then((r) => r.text())).toContain(`/blog/${slug}`);

    // --- guia monetizado de Roma: prévia, botões de ação e publicação ----------------------------
    const romaId = d1Query<{ id: string }>(persistTo, "SELECT id FROM blog_posts WHERE slug='roma-em-3-dias'")[0]!.id;
    const romaPrevia = await (await worker.fetch(`/blog/preview/${romaId}`, { headers: { cookie: jar.cookieHeader() } })).text();
    expect(romaPrevia).toContain('class="cta-pdf cta-pdf-topo"'); // botão do PDF no topo, dentro do cabeçalho da página
    expect(romaPrevia.indexOf('cta-pdf-topo')).toBeLessThan(romaPrevia.indexOf('class="post-body"'));
    expect(romaPrevia).toContain('href="/guias/roma-em-3-dias.pdf?utm_source=rotacerta&amp;utm_medium=blog&amp;utm_campaign=roma&amp;utm_content=pdf-1"');
    expect(romaPrevia).toContain('https://wa.me/351925307391?text=Oi%2C%20Rota%20Certa!%20Vi%20o%20guia%20de%20Roma');
    expect(romaPrevia.match(/cta-inativo/g)).toHaveLength(3); // 3 passeios, ainda sem ID do GetYourGuide
    expect(romaPrevia).not.toMatch(/—|--/);
    // fotos (migration 0025): capa e og:image do próprio site, 6 fotos com crédito, lazy e com largura e altura
    expect(romaPrevia).toContain('<meta property="og:image" content="' + ORIGIN + '/assets/blog/roma-3-dias.jpg">');
    expect(romaPrevia).toContain('<img class="ph-bg" src="/assets/blog/roma-3-dias.jpg"');
    expect(romaPrevia.match(/<figure class="foto-cred"><img src="\/assets\/blog\/roma-[a-z-]+\.jpg"[^>]* width="\d+" height="\d+" loading="lazy"/g)).toHaveLength(6);
    expect(romaPrevia.match(/<span class="foto-credito">Foto: [^<]+ \/ Unsplash<\/span>/g)).toHaveLength(6);
    // o editor aceita e devolve os blocos novos (round-trip pela API)
    const romaPost = (await (await worker.fetch(`/api/admin/blog/posts/${romaId}`, { headers: { cookie: jar.cookieHeader() } })).json() as { post: Record<string, unknown> & { body: Array<{ t: string }> } }).post;
    expect(romaPost.body.map((b) => b.t)).toEqual(expect.arrayContaining(['pdf', 'passeio', 'whatsapp', 'contato', 'afiliado']));
    const fotoRoma = romaPost.body.find((b) => b.t === 'img') as { t: string; credit?: string } | undefined;
    expect(fotoRoma?.credit).toMatch(/^Foto: .+ \/ Unsplash$/); // o editor devolve o crédito
    const creditoGrande = await worker.fetch(`/api/admin/blog/posts/${romaId}`, { method: 'PUT', headers: jar.json(), body: JSON.stringify({ ...romaPost, body: [{ t: 'img', src: '/assets/blog/roma-forum.jpg', credit: 'x'.repeat(121) }] }) });
    expect(creditoGrande.status).toBe(400);
    const comCarro = await worker.fetch(`/api/admin/blog/posts/${romaId}`, { method: 'PUT', headers: jar.json(), body: JSON.stringify({ ...romaPost, body: [...romaPost.body, { t: 'carro', title: 'Alugar carro em Roma?' }] }) });
    expect(comCarro.status, await comCarro.clone().text()).toBe(200);
    const semPdfBom = await worker.fetch(`/api/admin/blog/posts/${romaId}`, { method: 'PUT', headers: jar.json(), body: JSON.stringify({ ...romaPost, body: [{ t: 'pdf', href: 'https://evil.example/x.pdf' }] }) });
    expect(semPdfBom.status).toBe(400);
    expect((await semPdfBom.json() as { field: string }).field).toBe('body');
    expect((await worker.fetch(`/api/admin/blog/posts/${romaId}/publish`, { method: 'POST', headers: jar.json() })).status).toBe(200);
    const romaNoAr = await worker.fetch('/blog/roma-em-3-dias');
    expect(romaNoAr.status).toBe(200);
    const romaNoArHtml = await romaNoAr.text();
    // Neste teste o Worker recebe o host "placeholder" (não é localhost), ou seja, vale a regra de produção:
    // parceiro sem link configurado não aparece de jeito nenhum (nem marcado como inativo) e o aviso de afiliado some.
    expect(romaNoArHtml).not.toContain('Alugar carro em Roma?');
    expect(romaNoArHtml).not.toContain('cta-inativo');
    expect(romaNoArHtml).not.toContain('Passeios no Coliseu');
    expect(romaNoArHtml).not.toContain('aviso-afiliado');
    expect(romaNoArHtml).toContain('Cotar pelo WhatsApp');
    const romaPreviaCarro = await (await worker.fetch(`/blog/preview/${romaId}`, { headers: { cookie: jar.cookieHeader() } })).text();
    expect(romaPreviaCarro).toContain('Alugar carro em Roma?'); // a prévia do painel sempre mostra, marcado como inativo
    const curtoNoAr = await worker.fetch('/guia/roma', { redirect: 'manual' });
    expect(curtoNoAr.status).toBe(302);
    const destinoCurto = await worker.fetch(curtoNoAr.headers.get('location')!);
    expect(destinoCurto.status).toBe(200);
    expect(await destinoCurto.text()).toContain('Baixar o guia (PDF)');

    // --- tirar do ar e excluir ------------------------------------------------------------------
    expect((await worker.fetch(`/api/admin/blog/posts/${id}/unpublish`, { method: 'POST', headers: jar.json() })).status).toBe(200);
    expect((await worker.fetch(`/blog/${slug}`)).status).toBe(404);
    expect((await worker.fetch(`/api/admin/blog/posts/${id}`, { method: 'DELETE', headers: jar.json() })).status).toBe(200);
    const depois = await worker.fetch('/api/admin/blog', { headers: { cookie: jar.cookieHeader() } }).then((r) => r.json()) as { posts: unknown[] };
    expect(depois.posts).toHaveLength(38);
  }, 120_000);
});
