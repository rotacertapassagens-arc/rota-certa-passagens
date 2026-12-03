-- Guias repetidos (Semrush, 03/12/2026): os antigos saem do ar e do sitemap; o Worker responde 301
-- de /blog/<antigo> para o guia completo (GUIAS_FUNDIDOS em worker/blog.ts).
--   lisboa-em-3-dias      -> guia-lisboa-em-3-dias
--   roma-em-4-dias        -> roma-em-3-dias
--   paris-primeira-viagem -> paris-em-4-dias
-- Rollback: UPDATE blog_posts SET status='published', updated_at=CURRENT_TIMESTAMP WHERE slug IN (os 3).
-- published_at fica igual, então ao republicar o post volta com a mesma data.

INSERT INTO audit_events (id, actor_user_id, action, target_type, target_id, metadata)
SELECT lower(hex(randomblob(16))), NULL, 'blog.post_unpublished', 'blog_post', p.id,
       '{"via":"migration-0058","motivo":"guia repetido, 301"}'
  FROM blog_posts p
 WHERE p.slug IN ('lisboa-em-3-dias', 'roma-em-4-dias', 'paris-primeira-viagem')
   AND p.status = 'published';

UPDATE blog_posts
   SET status = 'draft',
       updated_at = CURRENT_TIMESTAMP
 WHERE slug IN ('lisboa-em-3-dias', 'roma-em-4-dias', 'paris-primeira-viagem')
   AND status = 'published';
