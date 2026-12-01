-- =====================================================================
-- Animalia Cash — permissões por perfil, proteção do histórico e fuso horário
-- Rodar por último no Supabase: SQL Editor > New query > colar este arquivo > Run.
-- Pode ser executado mais de uma vez. Não apaga dados.
-- Depende de schema.sql, estoque.sql, atendimentos.sql, comissao.sql e custos_mensais.sql.
--
-- ATENÇÃO: substitui TODAS as políticas (RLS) das tabelas listadas abaixo, inclusive de profiles.
-- Quem não tem registro ativo em profiles deixa de acessar os dados.
-- =====================================================================

begin;

-- 1. Sem um administrador ativo, ninguém conseguiria gerenciar o sistema depois: cancela tudo
do $$
begin
  if not exists (
    select 1
    from public.profiles p
    join auth.users u on u.id::text = p.id::text
    where p.role = 'Administrador' and coalesce(p.status, 'Ativo') <> 'Inativo'
  ) then
    raise exception 'Nenhum Administrador ativo em profiles. Cadastre um antes de rodar este arquivo.';
  end if;
end $$;

-- 2. Perfil de quem está logado (null se não tem perfil ou está inativo).
--    "security definer" evita que a política de profiles consulte a si mesma.
create or replace function public.perfil_atual() returns text
language sql stable security definer
set search_path = ''
as $$
  select p.role::text
  from public.profiles p
  where p.id::text = auth.uid()::text and coalesce(p.status, 'Ativo') <> 'Inativo'
$$;

create or replace function public.eh_admin() returns boolean
language sql stable
set search_path = ''
as $$ select coalesce(public.perfil_atual() = 'Administrador', false) $$;

create or replace function public.eh_equipe() returns boolean
language sql stable
set search_path = ''
as $$ select coalesce(public.perfil_atual() in ('Administrador', 'Veterinário', 'Esteticista Animal'), false) $$;

create or replace function public.atende_categoria(p_categoria text) returns boolean
language sql stable
set search_path = ''
as $$
  select coalesce(case public.perfil_atual()
    when 'Administrador' then true
    when 'Veterinário' then p_categoria in ('cirurgia', 'internacao')
    when 'Esteticista Animal' then p_categoria = 'banho_tosa'
  end, false)
$$;

revoke all on function public.perfil_atual(), public.eh_admin(), public.eh_equipe(), public.atende_categoria(text) from public, anon;
grant execute on function public.perfil_atual(), public.eh_admin(), public.eh_equipe(), public.atende_categoria(text) to authenticated;

-- 3. Políticas por tabela: quem lê, inclui, altera e exclui.
--    As antigas saem porque políticas se somam: uma "using (true)" anularia as novas.
do $$
declare
  t record;
  p record;
begin
  for t in
    select * from (values
      -- tabela                    ler                                                  incluir                        alterar                        excluir
      ('profiles',                'public.eh_admin() or id::text = auth.uid()::text',  'public.eh_admin()',           'public.eh_admin()',           'public.eh_admin()'),
      ('clinic_settings',         'public.eh_equipe()',                                'public.eh_admin()',           'public.eh_admin()',           'public.eh_admin()'),
      ('external_professionals',  'public.eh_equipe()',                                'public.eh_equipe()',          'public.eh_equipe()',          'public.eh_admin()'),
      ('insumos',                 'public.eh_equipe()',                                'public.eh_equipe()',          'public.eh_equipe()',          'public.eh_admin()'),
      ('procedures',              'public.eh_equipe()',                                'public.atende_categoria(category)', 'public.atende_categoria(category)', 'public.atende_categoria(category)'),
      ('procedure_items',         'public.eh_equipe()',                                'public.eh_equipe()',          'public.eh_equipe()',          'public.eh_equipe()'),
      ('procedure_professionals', 'public.eh_equipe()',                                'public.eh_equipe()',          'public.eh_equipe()',          'public.eh_equipe()'),
      ('estoque_lotes',           'public.eh_equipe()',                                'public.eh_admin()',           'public.eh_equipe()',          'public.eh_admin()'),
      ('estoque_movimentos',      'public.eh_equipe()',                                'public.eh_equipe()',          'public.eh_admin()',           'public.eh_admin()'),
      ('atendimentos',            'public.atende_categoria(categoria)',                'public.atende_categoria(categoria)', 'public.atende_categoria(categoria)', 'public.eh_admin()'),
      ('custos_fixos',            'public.eh_admin()',                                 'public.eh_admin()',           'public.eh_admin()',           'public.eh_admin()'),
      ('custos_mensais',          'public.eh_admin()',                                 'public.eh_admin()',           'public.eh_admin()',           'public.eh_admin()'),
      ('taxas_pagamento',         'public.eh_equipe()',                                'public.eh_admin()',           'public.eh_admin()',           'public.eh_admin()'),
      ('templates_procedimentos', 'public.eh_admin()',                                 'public.eh_admin()',           'public.eh_admin()',           'public.eh_admin()')
    ) as x (tabela, ler, incluir, alterar, excluir)
  loop
    if to_regclass('public.' || t.tabela) is null then
      raise notice 'Tabela % não existe, ignorada.', t.tabela;
      continue;
    end if;
    execute format('alter table public.%I enable row level security', t.tabela);
    for p in select policyname from pg_policies where schemaname = 'public' and tablename = t.tabela loop
      execute format('drop policy %I on public.%I', p.policyname, t.tabela);
    end loop;
    execute format('create policy "Ler" on public.%I for select to authenticated using (%s)', t.tabela, t.ler);
    execute format('create policy "Incluir" on public.%I for insert to authenticated with check (%s)', t.tabela, t.incluir);
    execute format('create policy "Alterar" on public.%I for update to authenticated using (%s) with check (%s)', t.tabela, t.alterar, t.alterar);
    execute format('create policy "Excluir" on public.%I for delete to authenticated using (%s)', t.tabela, t.excluir);
    execute format('revoke all on public.%I from anon', t.tabela);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t.tabela);
  end loop;
end $$;

-- 4. Um insumo com lotes ou movimentações não pode ser excluído (antes, o histórico era apagado junto)
do $$
declare
  t text;
  c record;
begin
  foreach t in array array['estoque_lotes', 'estoque_movimentos'] loop
    for c in
      select conname from pg_constraint
      where contype = 'f' and conrelid = ('public.' || t)::regclass and confrelid = 'public.insumos'::regclass
    loop
      execute format('alter table public.%I drop constraint %I', t, c.conname);
    end loop;
    execute format(
      'alter table public.%I add constraint %I foreign key (insumo_id) references public.insumos (id) on delete restrict',
      t, t || '_insumo_id_fkey'
    );
  end loop;
end $$;

-- 5. Custo dos terceirizados no dia do atendimento (vazio nos antigos, que seguem a ficha)
alter table public.atendimentos
  add column if not exists terceirizados_valor numeric(12, 2) check (terceirizados_valor >= 0);

-- 6. "Hoje" no horário do Brasil: em UTC, depois das 21h o banco já estava no dia seguinte
alter function public.registrar_consumo_estoque(jsonb, text, text, text, uuid) set timezone = 'America/Sao_Paulo';
alter function public.registrar_atendimento(text, text, text, date, text, integer, numeric, text, numeric, text, text, jsonb) set timezone = 'America/Sao_Paulo';
alter function public.concluir_atendimento(uuid, date, jsonb) set timezone = 'America/Sao_Paulo';

commit;
