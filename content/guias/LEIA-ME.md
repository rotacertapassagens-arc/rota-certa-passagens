# Conteúdo dos guias: o que vale é o banco

Estes JSON são a origem de cada guia **no dia em que ele entrou** (as migrations antigas são conferidas contra eles nos testes, por isso não mudam).

Depois disso, algumas mudanças foram feitas só no banco, por migration:

- **0059**: título, destaque, resumo e 1º parágrafo dos 28 guias no formato "O que fazer em X" (antes x depois em `semrush-2026-12/rota-certa/frente3-titulos-proposta.md`).
- **0062**: seção "Próximos passos" no fim do `milhas-sem-misterio`.

Por isso:

- `tools/gerar-migration-guia.ts --atualizar-rascunho` é seguro: só toca post em **rascunho**; guia publicado nunca muda.
- Para mexer num guia publicado, edite pelo painel (/admin-blog) ou escreva uma migration de UPDATE nova. **Não** copie título ou texto destes JSON de volta para o banco, porque o título antigo voltaria.
