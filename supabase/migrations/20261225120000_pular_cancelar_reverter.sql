-- Pular semana, cancelar e reverter, no modelo do NutroClinic, corrigindo:
--  * pular jogava a dose em cima de uma semana já feita/pulada (a dose sumia do cronograma);
--  * desfazer o pulo puxava doses erradas (agora cada pulo guarda o que moveu, de onde e para onde);
--  * cancelar orçamento apagava as doses (agora só marca como canceladas e dá para reverter);
--  * editar dose não ajustava o estoque se o produto saiu da composição;
--  * trocar medicação contava a dose do substituto como se fosse do item original.

alter table public.plan_doses drop constraint plan_doses_status_check;
alter table public.plan_doses add constraint plan_doses_status_check
  check (status in ('prevista', 'realizada', 'cancelada'));

alter table public.applications add column movimentos jsonb;
alter table public.plans add column motivo_status text;
alter table public.quotes
  add column status_anterior text,
  add column plano_status_anterior text;

-- Orçamentos já cancelados: recupera o status anterior pela auditoria.
update public.quotes q
   set status_anterior = (
     select a.dados ->> 'status_anterior' from public.audit_log a
      where a.acao = 'cancelar_orcamento' and a.registro_id = q.id
      order by a.created_at desc limit 1)
 where q.status = 'cancelado';

-- ─── Visões: dose cancelada não conta ───
create or replace view public.v_saldo_compra with (security_invoker = true) as
select
  p.id as purchase_id, p.plan_id, p.procedure_id, pr.nome as procedimento, pr.codigo, p.vendido_por,
  p.quantidade, p.unidade_dose, p.dose_padrao, p.contratado,
  coalesce((select sum(d.dose) from public.plan_doses d
             where d.purchase_id = p.id and d.status <> 'cancelada'), 0) as prescrito,
  coalesce((
    select sum(case when i.substituto then coalesce(i.dose_original, i.dose_prevista) else i.dose_real end)
      from public.application_items i
      join public.applications a on a.id = i.application_id
     where i.purchase_id = p.id and a.status = 'concluida'
  ), 0) as aplicado
from public.plan_purchases p
join public.procedures pr on pr.id = p.procedure_id;

create or replace view public.v_progresso_plano with (security_invoker = true) as
select
  pl.id as plan_id, pl.patient_id, pl.status,
  (select count(*) from (
     select distinct semana, sub_semana from public.plan_doses d
      where d.plan_id = pl.id and d.status <> 'cancelada') s) as semanas_previstas,
  (select count(*) from public.applications a where a.plan_id = pl.id and a.status = 'concluida') as semanas_realizadas,
  (select count(*) from public.applications a where a.plan_id = pl.id and a.status = 'pulada') as semanas_puladas,
  (select min(semana) from public.plan_doses d where d.plan_id = pl.id and d.status = 'prevista') as proxima_semana
from public.plans pl;

-- ─── Pular ───
-- Todas as doses previstas a partir desta semana andam para a próxima semana livre (nunca caem numa
-- semana já feita ou pulada). As aplicações já feitas não mudam de lugar.
create or replace function public.pular_semana(p_plan_id uuid, p_semana int, p_sub_semana int, p_motivo text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.plans;
  v_app uuid;
  v_sem int;
  v_novo int;
  v_ultimo int := p_semana;
  v_mapa jsonb := '{}'::jsonb;
  v_mov jsonb;
begin
  perform public.exigir_papel(array['admin', 'medico', 'enfermagem']);
  if coalesce(trim(p_motivo), '') = '' then raise exception 'Informe o motivo.'; end if;

  select * into v_plan from public.plans where id = p_plan_id for update;
  if not found then raise exception 'Plano não encontrado.'; end if;
  if v_plan.status <> 'ativo' then raise exception 'O plano não está ativo.'; end if;

  if exists (
    select 1 from public.applications
     where plan_id = p_plan_id and semana = p_semana and sub_semana = p_sub_semana
       and status in ('concluida', 'pulada')
  ) then
    raise exception 'Esta semana já foi realizada ou pulada.';
  end if;
  if not exists (
    select 1 from public.plan_doses
     where plan_id = p_plan_id and semana = p_semana and sub_semana = p_sub_semana and status = 'prevista'
  ) then
    raise exception 'Não há medicação prevista nesta semana.';
  end if;

  for v_sem in
    select distinct semana from public.plan_doses
     where plan_id = p_plan_id and status = 'prevista' and semana >= p_semana order by semana
  loop
    v_novo := greatest(v_sem, v_ultimo) + 1;
    while exists (
      select 1 from public.applications
       where plan_id = p_plan_id and semana = v_novo and status in ('concluida', 'pulada')
    ) loop
      v_novo := v_novo + 1;
    end loop;
    v_mapa := v_mapa || jsonb_build_object(v_sem::text, v_novo);
    v_ultimo := v_novo;
  end loop;

  select jsonb_agg(jsonb_build_object('dose', id, 'de', semana, 'para', (v_mapa ->> semana::text)::int))
    into v_mov
    from public.plan_doses
   where plan_id = p_plan_id and status = 'prevista' and semana >= p_semana;

  update public.plan_doses
     set semana = (v_mapa ->> semana::text)::int
   where plan_id = p_plan_id and status = 'prevista' and semana >= p_semana;

  insert into public.applications (
    plan_id, patient_id, semana, sub_semana, data_aplicacao, status, enfermeiro_id, observacoes, movimentos
  ) values (
    p_plan_id, v_plan.patient_id, p_semana, p_sub_semana, current_date, 'pulada', auth.uid(), trim(p_motivo), v_mov
  ) returning id into v_app;

  perform public.auditar('pular_semana', 'applications', v_app, trim(p_motivo),
    jsonb_build_object('semana', p_semana, 'sub_semana', p_sub_semana, 'movimentos', v_mov));
  return v_app;
end;
$$;

-- ─── Cancelar aplicação feita / desfazer pulo ───
create or replace function public.cancelar_aplicacao(p_application_id uuid, p_senha text, p_motivo text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_app public.applications;
  v_plan public.plans;
  v_cons record;
  v_depois int;
  v_mov jsonb;
  v_conflito int;
  v_orc_cancelado boolean;
begin
  perform public.exigir_papel(array['admin', 'medico', 'enfermagem']);
  perform public._conferir_senha(p_senha);
  if coalesce(trim(p_motivo), '') = '' then raise exception 'Informe o motivo.'; end if;

  select * into v_app from public.applications where id = p_application_id;
  if not found then raise exception 'Aplicação não encontrada.'; end if;
  select * into v_plan from public.plans where id = v_app.plan_id for update;
  select * into v_app from public.applications where id = p_application_id for update;
  if v_app.status = 'cancelada' then raise exception 'Esta aplicação já foi cancelada.'; end if;

  if v_app.status = 'concluida' then
    for v_cons in
      select c.lot_id, c.quantidade
        from public.application_consumptions c
        join public.application_items i on i.id = c.application_item_id
       where i.application_id = v_app.id
    loop
      perform public._mover_lote(v_cons.lot_id, -v_cons.quantidade, 'estorno', 'application', v_app.id,
        'Cancelamento: ' || p_motivo);
    end loop;

    -- Orçamento cancelado: a dose não volta a ficar pendente (volta se o cancelamento for revertido).
    v_orc_cancelado := exists (select 1 from public.quotes where plan_id = v_app.plan_id and status = 'cancelado');
    update public.plan_doses d
       set status = case when v_orc_cancelado then 'cancelada' else 'prevista' end
      from public.application_items i
     where i.application_id = v_app.id and d.id = i.plan_dose_id;
  else
    select max(semana) into v_depois from public.applications
     where plan_id = v_app.plan_id and status = 'pulada' and created_at > v_app.created_at;
    if v_depois is not null then
      raise exception 'Desfaça primeiro o pulo mais recente (semana %).', v_depois;
    end if;

    v_mov := v_app.movimentos;
    if v_mov is null then
      -- pulo antigo, sem registro do que andou: todas as previstas seguintes voltam uma semana
      select jsonb_agg(jsonb_build_object('dose', id, 'de', semana - 1, 'para', semana)) into v_mov
        from public.plan_doses
       where plan_id = v_app.plan_id and status = 'prevista' and semana > v_app.semana;
    end if;
    v_mov := coalesce(v_mov, '[]'::jsonb);

    select min(d.semana) into v_conflito
      from jsonb_array_elements(v_mov) m join public.plan_doses d on d.id = (m ->> 'dose')::uuid
     where d.status = 'realizada';
    if v_conflito is not null then
      raise exception 'A semana % já foi aplicada depois deste pulo; não dá mais para desfazer.', v_conflito;
    end if;

    -- só volta a dose que continua onde o pulo a deixou
    select min((m ->> 'de')::int) into v_conflito
      from jsonb_array_elements(v_mov) m
      join public.plan_doses d on d.id = (m ->> 'dose')::uuid
      join public.applications a on a.plan_id = v_app.plan_id and a.semana = (m ->> 'de')::int
       and a.sub_semana = d.sub_semana and a.status in ('concluida', 'pulada') and a.id <> v_app.id
     where d.status = 'prevista' and d.semana = (m ->> 'para')::int;
    if v_conflito is not null then
      raise exception 'A semana % já foi realizada ou pulada; não dá mais para desfazer.', v_conflito;
    end if;

    update public.plan_doses d
       set semana = (m.v ->> 'de')::int
      from jsonb_array_elements(v_mov) as m(v)
     where d.id = (m.v ->> 'dose')::uuid and d.status = 'prevista' and d.semana = (m.v ->> 'para')::int;
  end if;

  update public.applications
     set status = 'cancelada', cancelado_em = now(), cancelado_por = auth.uid(), cancelamento_motivo = trim(p_motivo)
   where id = v_app.id;

  perform public.auditar('cancelar_aplicacao', 'applications', v_app.id, trim(p_motivo),
    jsonb_build_object('status_anterior', v_app.status, 'semana', v_app.semana));
end;
$$;

-- ─── Cancelar orçamento: marca as doses, não apaga ───
create or replace function public.cancelar_orcamento(p_quote_id uuid, p_motivo text, p_senha text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_quote public.quotes;
  v_plano_status text;
  v_canceladas int := 0;
begin
  perform public.exigir_papel(array['admin', 'medico', 'enfermagem']);
  if coalesce(trim(p_motivo), '') = '' then raise exception 'Informe o motivo do cancelamento.'; end if;

  select * into v_quote from public.quotes where id = p_quote_id for update;
  if not found then raise exception 'Orçamento não encontrado.'; end if;
  if v_quote.status = 'cancelado' then raise exception 'Este orçamento já está cancelado.'; end if;

  if v_quote.status = 'aprovado' then
    perform public._conferir_senha(p_senha);
    if v_quote.plan_id is not null then
      select status into v_plano_status from public.plans where id = v_quote.plan_id for update;
      update public.plan_doses set status = 'cancelada' where plan_id = v_quote.plan_id and status = 'prevista';
      get diagnostics v_canceladas = row_count;
      update public.plans set status = 'encerrado', motivo_status = 'Orçamento cancelado: ' || trim(p_motivo)
       where id = v_quote.plan_id;
    end if;
  end if;

  update public.quotes
     set status = 'cancelado', status_anterior = v_quote.status, plano_status_anterior = v_plano_status,
         motivo_status = trim(p_motivo), status_alterado_em = now(), status_alterado_por = auth.uid()
   where id = p_quote_id;

  perform public.auditar('cancelar_orcamento', 'quotes', p_quote_id, trim(p_motivo),
    jsonb_build_object('numero', v_quote.numero, 'status_anterior', v_quote.status, 'doses_canceladas', v_canceladas));
end;
$$;

create or replace function public.marcar_orcamento_perdido(p_quote_id uuid, p_motivo text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_quote public.quotes;
begin
  perform public.exigir_papel(array['admin', 'medico', 'enfermagem']);
  if coalesce(trim(p_motivo), '') = '' then raise exception 'Informe o motivo da perda.'; end if;
  select * into v_quote from public.quotes where id = p_quote_id for update;
  if not found then raise exception 'Orçamento não encontrado.'; end if;
  if v_quote.status not in ('rascunho', 'enviado') then
    raise exception 'Só orçamentos em aberto podem ser marcados como perdidos.';
  end if;
  update public.quotes
     set status = 'perdido', status_anterior = v_quote.status, motivo_status = trim(p_motivo),
         status_alterado_em = now(), status_alterado_por = auth.uid()
   where id = p_quote_id;
  perform public.auditar('orcamento_perdido', 'quotes', p_quote_id, trim(p_motivo), null);
end;
$$;

-- Reverter cancelamento / reabrir perdido. Devolve quantas doses voltaram para a prescrição.
create or replace function public.reverter_orcamento(p_quote_id uuid, p_senha text default null)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_quote public.quotes;
  v_destino text;
  v_doses int := 0;
begin
  perform public.exigir_papel(array['admin', 'medico', 'enfermagem']);
  select * into v_quote from public.quotes where id = p_quote_id for update;
  if not found then raise exception 'Orçamento não encontrado.'; end if;
  if v_quote.status not in ('cancelado', 'perdido') then
    raise exception 'Só orçamento cancelado ou perdido pode ser reaberto.';
  end if;
  v_destino := coalesce(v_quote.status_anterior, case when v_quote.plan_id is not null then 'aprovado' else 'rascunho' end);

  if v_destino = 'aprovado' then
    perform public._conferir_senha(p_senha);
    perform 1 from public.plans where id = v_quote.plan_id for update;
    update public.plan_doses set status = 'prevista' where plan_id = v_quote.plan_id and status = 'cancelada';
    get diagnostics v_doses = row_count;
    update public.plans set status = coalesce(v_quote.plano_status_anterior, 'ativo'), motivo_status = null
     where id = v_quote.plan_id;
  end if;

  update public.quotes
     set status = v_destino, status_anterior = null, plano_status_anterior = null, motivo_status = null,
         status_alterado_em = now(), status_alterado_por = auth.uid()
   where id = p_quote_id;

  perform public.auditar('reverter_orcamento', 'quotes', p_quote_id, null,
    jsonb_build_object('de', v_quote.status, 'para', v_destino, 'motivo_anterior', v_quote.motivo_status, 'doses', v_doses));
  return v_doses;
end;
$$;

-- ─── Pausar, encerrar e reabrir o plano, com motivo e registro ───
create or replace function public.mudar_status_plano(p_plan_id uuid, p_status text, p_motivo text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.plans;
begin
  perform public.exigir_papel(array['admin', 'medico']);
  if p_status not in ('ativo', 'pausado', 'encerrado') then raise exception 'Status inválido.'; end if;
  select * into v_plan from public.plans where id = p_plan_id for update;
  if not found then raise exception 'Plano não encontrado.'; end if;
  if v_plan.status = p_status then return; end if;
  if p_status = 'encerrado' and coalesce(trim(p_motivo), '') = '' then raise exception 'Informe o motivo.'; end if;
  if v_plan.status = 'encerrado'
     and exists (select 1 from public.quotes where plan_id = p_plan_id and status = 'cancelado') then
    raise exception 'O orçamento deste plano foi cancelado. Reverta o cancelamento no orçamento.';
  end if;
  update public.plans
     set status = p_status, motivo_status = case when p_status = 'ativo' then null else nullif(trim(p_motivo), '') end
   where id = p_plan_id;
  perform public.auditar('mudar_status_plano', 'plans', p_plan_id, nullif(trim(p_motivo), ''),
    jsonb_build_object('de', v_plan.status, 'para', p_status));
end;
$$;

-- ─── Prescrição: mantém a identidade e a observação das doses (o desfazer do pulo depende disso) ───
create or replace function public.salvar_prescricao(p_plan_id uuid, p_doses jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_esperadas int;
  v_inseridas int;
  v_ids uuid[];
  v_excesso record;
  v_travada record;
begin
  perform public.exigir_papel(array['admin', 'medico']);

  if exists (select 1 from public.plans where id = p_plan_id and status = 'encerrado') then
    raise exception 'Plano encerrado não pode ser alterado.';
  end if;

  v_esperadas := jsonb_array_length(coalesce(p_doses, '[]'::jsonb));

  with apagadas as (
    delete from public.plan_doses where plan_id = p_plan_id and status = 'prevista' returning id
  )
  select coalesce(array_agg(id), '{}') into v_ids from apagadas;

  insert into public.plan_doses (
    id, plan_id, purchase_id, semana, sub_semana, dose, observacao,
    substituto_procedure_id, substituto_dose, substituto_unidade, troca_motivo, trocado_por, trocado_em
  )
  select case when nullif(d ->> 'id', '')::uuid = any (v_ids) then (d ->> 'id')::uuid else gen_random_uuid() end,
         p_plan_id, p.id, (d ->> 'semana')::int, coalesce((d ->> 'sub_semana')::int, 1),
         (d ->> 'dose')::numeric, d ->> 'observacao',
         nullif(d ->> 'substituto_procedure_id', '')::uuid, nullif(d ->> 'substituto_dose', '')::numeric,
         nullif(d ->> 'substituto_unidade', ''), d ->> 'troca_motivo',
         nullif(d ->> 'trocado_por', '')::uuid, nullif(d ->> 'trocado_em', '')::timestamptz
    from jsonb_array_elements(coalesce(p_doses, '[]'::jsonb)) d
    join public.plan_purchases p on p.id = (d ->> 'purchase_id')::uuid and p.plan_id = p_plan_id;
  get diagnostics v_inseridas = row_count;

  if v_inseridas <> v_esperadas then
    raise exception 'Há doses ligadas a itens que não pertencem a este plano.';
  end if;

  select d.semana, d.sub_semana into v_travada
    from public.plan_doses d
    join public.applications a
      on a.plan_id = d.plan_id and a.semana = d.semana and a.sub_semana = d.sub_semana
     and a.status in ('concluida', 'pulada')
   where d.plan_id = p_plan_id and d.status = 'prevista'
   limit 1;
  if found then
    raise exception 'A semana %·% já foi realizada ou pulada e não pode receber doses.',
      v_travada.semana, v_travada.sub_semana;
  end if;

  select pr.nome, p.contratado, sum(d.dose) as total
    into v_excesso
    from public.plan_purchases p
    join public.procedures pr on pr.id = p.procedure_id
    join public.plan_doses d on d.purchase_id = p.id and d.status <> 'cancelada'
   where p.plan_id = p_plan_id
   group by p.id, pr.nome, p.contratado
  having sum(d.dose) > p.contratado
   limit 1;
  if found then
    raise exception 'Excede o contratado em %: prescrito %, contratado %.',
      v_excesso.nome, v_excesso.total, v_excesso.contratado;
  end if;

  perform public.auditar('salvar_prescricao', 'plans', p_plan_id, null,
    jsonb_build_object('doses', v_esperadas));
end;
$$;

-- ─── Editar dose: ajusta o estoque mesmo se o produto saiu da composição ───
create or replace function public.editar_dose_aplicacao(
  p_application_item_id uuid, p_nova_dose numeric, p_senha text, p_motivo text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item public.application_items;
  v_app public.applications;
  v_cons record;
  v_nova_qtd numeric;
  v_delta numeric;
begin
  perform public.exigir_papel(array['admin', 'medico', 'enfermagem']);
  perform public._conferir_senha(p_senha);
  if coalesce(trim(p_motivo), '') = '' then raise exception 'Informe o motivo.'; end if;
  if p_nova_dose is null or p_nova_dose <= 0 then raise exception 'Dose deve ser maior que zero.'; end if;

  select * into v_item from public.application_items where id = p_application_item_id for update;
  if not found then raise exception 'Item não encontrado.'; end if;
  select * into v_app from public.applications where id = v_item.application_id;
  if v_app.status <> 'concluida' then raise exception 'Só aplicações realizadas podem ser editadas.'; end if;

  for v_cons in
    select c.id, c.lot_id, c.quantidade, pr.unidade
      from public.application_consumptions c
      join public.products pr on pr.id = c.product_id
     where c.application_item_id = v_item.id
  loop
    -- produto na unidade da dose acompanha a dose; os demais (ampola, seringa) ficam como foram consumidos
    v_nova_qtd := public.consumo_produto(v_cons.unidade, v_item.unidade, p_nova_dose, v_cons.quantidade);
    v_delta := v_nova_qtd - v_cons.quantidade;
    continue when v_delta = 0;
    perform public._mover_lote(
      v_cons.lot_id, v_delta, case when v_delta > 0 then 'saida' else 'estorno' end,
      'application', v_app.id, 'Edição de dose: ' || p_motivo
    );
    update public.application_consumptions set quantidade = v_nova_qtd where id = v_cons.id;
  end loop;

  update public.application_items set dose_real = p_nova_dose where id = v_item.id;

  perform public.auditar('editar_dose', 'application_items', v_item.id, p_motivo,
    jsonb_build_object('de', v_item.dose_real, 'para', p_nova_dose));
end;
$$;

-- ─── Trocar medicação: dose substituída conta a dose original do item ───
create or replace function public.trocar_medicacao(
  p_quote_id uuid, p_purchase_id uuid, p_novo_procedure_id uuid,
  p_quantidade numeric, p_unidade_dose text, p_dose_padrao numeric, p_motivo text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_quote public.quotes;
  v_compra public.plan_purchases;
  v_proc public.procedures;
  v_nome_antigo text;
  v_aplicado numeric;
  v_dose numeric;
begin
  perform public.exigir_papel(array['admin', 'medico', 'enfermagem']);
  if coalesce(trim(p_motivo), '') = '' then raise exception 'Informe o motivo da troca.'; end if;
  if p_quantidade is null or p_quantidade <= 0 then raise exception 'Informe a quantidade da medicação nova.'; end if;

  select * into v_quote from public.quotes where id = p_quote_id for update;
  if not found or v_quote.status <> 'aprovado' or v_quote.plan_id is null then
    raise exception 'Troca só em orçamento aprovado.';
  end if;
  select * into v_compra from public.plan_purchases where id = p_purchase_id and plan_id = v_quote.plan_id for update;
  if not found then raise exception 'Item não pertence a este orçamento.'; end if;
  select * into v_proc from public.procedures where id = p_novo_procedure_id;
  if not found then raise exception 'Medicação nova não encontrada.'; end if;
  select nome into v_nome_antigo from public.procedures where id = v_compra.procedure_id;

  select coalesce(sum(case when i.substituto then coalesce(i.dose_original, i.dose_prevista) else i.dose_real end), 0)
    into v_aplicado
    from public.application_items i join public.applications a on a.id = i.application_id
   where i.purchase_id = v_compra.id and a.status = 'concluida';
  -- o que já está marcado como realizado na prescrição também precisa caber no item reduzido
  v_aplicado := greatest(v_aplicado, coalesce((
    select sum(dose) from public.plan_doses where purchase_id = v_compra.id and status = 'realizada'), 0));

  delete from public.plan_doses where purchase_id = v_compra.id and status = 'prevista';

  if v_aplicado = 0 then
    if exists (select 1 from public.plan_doses where purchase_id = v_compra.id) then
      raise exception 'Item com doses registradas não pode ser trocado por inteiro.';
    end if;
    delete from public.plan_purchases where id = v_compra.id;
  else
    -- reduz o item antigo ao que já foi aplicado
    update public.plan_purchases
       set quantidade = case when vendido_por = 'aplicacao' then v_aplicado / dose_padrao else v_aplicado end,
           observacao = trim(coalesce(observacao || ' · ', '') || 'Trocado por ' || v_proc.nome)
     where id = v_compra.id;
  end if;

  v_dose := case when p_unidade_dose = 'aplicacao' then 1 else p_dose_padrao end;

  insert into public.plan_purchases (plan_id, procedure_id, vendido_por, quantidade, unidade_dose, dose_padrao, observacao)
  values (v_quote.plan_id, v_proc.id, v_proc.forma_venda, p_quantidade, p_unidade_dose, v_dose,
          'Troca de ' || v_nome_antigo || ': ' || trim(p_motivo));

  insert into public.quote_items (
    quote_id, procedure_id, descricao, vendido_por, quantidade, unidade_dose, dose_padrao,
    preco_unitario, observacao, cortesia, ordem
  ) values (
    p_quote_id, v_proc.id, v_proc.nome || ' (troca de ' || v_nome_antigo || ')', v_proc.forma_venda,
    p_quantidade, p_unidade_dose, v_dose, 0, trim(p_motivo), true,
    coalesce((select max(ordem) + 1 from public.quote_items where quote_id = p_quote_id), 0)
  );

  perform public.auditar('trocar_medicacao', 'quotes', p_quote_id, trim(p_motivo),
    jsonb_build_object('de', v_nome_antigo, 'para', v_proc.nome, 'aplicado_antes', v_aplicado, 'quantidade_nova', p_quantidade));
end;
$$;

revoke execute on function public.reverter_orcamento(uuid, text) from public, anon;
revoke execute on function public.mudar_status_plano(uuid, text, text) from public, anon;
grant execute on function public.reverter_orcamento(uuid, text) to authenticated;
grant execute on function public.mudar_status_plano(uuid, text, text) to authenticated;
