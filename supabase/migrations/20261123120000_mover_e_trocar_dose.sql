-- Na hora de realizar: mover uma dose (inteira ou parte) para outra semana e trocar a medicação de uma dose.
-- Como no NutroClinic, a troca guarda o item original: o saldo comprado continua contando o original,
-- e a baixa de estoque sai do substituto.

alter table public.plan_doses
  add column substituto_procedure_id uuid references public.procedures (id),
  add column substituto_dose numeric check (substituto_dose is null or substituto_dose > 0),
  add column substituto_unidade text check (substituto_unidade is null or substituto_unidade in ('ui', 'ml', 'aplicacao')),
  add column troca_motivo text,
  add column trocado_por uuid references public.profiles (id),
  add column trocado_em timestamptz;

alter table public.application_items
  add column substituto boolean not null default false,
  add column dose_original numeric;

-- Saldo: dose trocada conta a dose original prescrita, não a do substituto.
create or replace view public.v_saldo_compra with (security_invoker = true) as
select
  p.id as purchase_id,
  p.plan_id,
  p.procedure_id,
  pr.nome as procedimento,
  pr.codigo,
  p.vendido_por,
  p.quantidade,
  p.unidade_dose,
  p.dose_padrao,
  p.contratado,
  coalesce((select sum(d.dose) from public.plan_doses d where d.purchase_id = p.id), 0) as prescrito,
  coalesce((
    select sum(case when i.substituto then coalesce(i.dose_original, i.dose_prevista) else i.dose_real end)
      from public.application_items i
      join public.applications a on a.id = i.application_id
     where i.purchase_id = p.id and a.status = 'concluida'
  ), 0) as aplicado
from public.plan_purchases p
join public.procedures pr on pr.id = p.procedure_id;

-- ─── Mover dose ─────────────────────────────────────────────
-- p_quantidade nula (ou igual à dose) = move inteira; menor = move só essa parte (somente para frente).
create or replace function public.mover_dose(p_dose_id uuid, p_semana int, p_sub_semana int, p_quantidade numeric default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_dose public.plan_doses;
  v_plan public.plans;
  v_alvo public.plan_doses;
  v_qtd numeric;
  v_qtd_alvo int;
begin
  perform public.exigir_papel(array['admin', 'medico', 'enfermagem']);

  select * into v_dose from public.plan_doses where id = p_dose_id for update;
  if not found then raise exception 'Dose não encontrada.'; end if;
  if v_dose.status <> 'prevista' then raise exception 'Esta dose já foi aplicada.'; end if;
  select * into v_plan from public.plans where id = v_dose.plan_id;
  if v_plan.status = 'encerrado' then raise exception 'Plano encerrado.'; end if;
  if p_semana < 1 or p_sub_semana not in (1, 2) then raise exception 'Semana de destino inválida.'; end if;
  if p_semana = v_dose.semana and p_sub_semana = v_dose.sub_semana then raise exception 'Escolha outra semana.'; end if;
  if exists (
    select 1 from public.applications
     where plan_id = v_dose.plan_id and semana = p_semana and sub_semana = p_sub_semana
       and status in ('concluida', 'pulada')
  ) then
    raise exception 'A semana de destino já foi realizada ou pulada.';
  end if;

  v_qtd := coalesce(p_quantidade, v_dose.dose);
  if v_qtd <= 0 then raise exception 'Quantidade inválida.'; end if;

  if v_qtd >= v_dose.dose then
    update public.plan_doses set semana = p_semana, sub_semana = p_sub_semana where id = v_dose.id;
  else
    if v_dose.substituto_procedure_id is not null then
      raise exception 'Dose trocada só pode ser movida inteira.';
    end if;
    if (p_semana, p_sub_semana) <= (v_dose.semana, v_dose.sub_semana) then
      raise exception 'Parte da dose só pode ir para uma semana seguinte.';
    end if;

    update public.plan_doses set dose = dose - v_qtd where id = v_dose.id;

    -- Já existe uma dose desse item no destino? Soma nela; senão cria uma nova.
    select count(*) into v_qtd_alvo from public.plan_doses
     where plan_id = v_dose.plan_id and purchase_id = v_dose.purchase_id and status = 'prevista'
       and semana = p_semana and sub_semana = p_sub_semana and substituto_procedure_id is null;
    if v_qtd_alvo = 1 then
      select * into v_alvo from public.plan_doses
       where plan_id = v_dose.plan_id and purchase_id = v_dose.purchase_id and status = 'prevista'
         and semana = p_semana and sub_semana = p_sub_semana and substituto_procedure_id is null
       for update;
      update public.plan_doses
         set dose = dose + v_qtd,
             observacao = trim(coalesce(observacao || ' · ', '') || '+' || v_qtd || ' da semana ' || v_dose.semana)
       where id = v_alvo.id;
    else
      insert into public.plan_doses (plan_id, purchase_id, semana, sub_semana, dose, observacao)
      values (v_dose.plan_id, v_dose.purchase_id, p_semana, p_sub_semana, v_qtd,
              'Restante da semana ' || v_dose.semana || ' (' || v_qtd || ')');
    end if;
  end if;

  perform public.auditar('mover_dose', 'plan_doses', v_dose.id, null,
    jsonb_build_object('de', v_dose.semana || '-' || v_dose.sub_semana, 'para', p_semana || '-' || p_sub_semana,
                       'quantidade', v_qtd, 'dose', v_dose.dose));
end;
$$;

-- ─── Trocar a medicação de uma dose (e opcionalmente das próximas do mesmo item) ───
create or replace function public.trocar_dose(
  p_dose_id uuid, p_novo_procedure_id uuid, p_motivo text, p_proximas boolean default false
)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_dose public.plan_doses;
  v_proc public.procedures;
  v_unidade text;
  v_qtd numeric;
  v_n int;
begin
  perform public.exigir_papel(array['admin', 'medico', 'enfermagem']);
  if coalesce(trim(p_motivo), '') = '' then raise exception 'Informe o motivo da troca.'; end if;

  select * into v_dose from public.plan_doses where id = p_dose_id for update;
  if not found then raise exception 'Dose não encontrada.'; end if;
  if v_dose.status <> 'prevista' then raise exception 'Esta dose já foi aplicada.'; end if;
  select * into v_proc from public.procedures where id = p_novo_procedure_id;
  if not found then raise exception 'Medicação nova não encontrada.'; end if;

  -- Dose do substituto: a do primeiro produto em UI/mL da composição; senão 1 aplicação.
  select pr.unidade, pi.quantidade_padrao into v_unidade, v_qtd
    from public.procedure_items pi join public.products pr on pr.id = pi.product_id
   where pi.procedure_id = v_proc.id and pr.unidade in ('ui', 'ml')
   order by pi.quantidade_padrao desc
   limit 1;
  if v_unidade is null then v_unidade := 'aplicacao'; v_qtd := 1; end if;

  -- Voltar para a medicação original desfaz a troca.
  update public.plan_doses d
     set substituto_procedure_id = case when p_novo_procedure_id = pu.procedure_id then null else p_novo_procedure_id end,
         substituto_dose = case when p_novo_procedure_id = pu.procedure_id then null else v_qtd end,
         substituto_unidade = case when p_novo_procedure_id = pu.procedure_id then null else v_unidade end,
         troca_motivo = case when p_novo_procedure_id = pu.procedure_id then null else trim(p_motivo) end,
         trocado_por = auth.uid(),
         trocado_em = now()
    from public.plan_purchases pu
   where pu.id = d.purchase_id
     and d.status = 'prevista'
     and (d.id = v_dose.id
          or (p_proximas and d.purchase_id = v_dose.purchase_id
              and (d.semana, d.sub_semana) > (v_dose.semana, v_dose.sub_semana)));
  get diagnostics v_n = row_count;

  perform public.auditar('trocar_dose', 'plan_doses', v_dose.id, trim(p_motivo),
    jsonb_build_object('para', v_proc.nome, 'doses', v_n, 'proximas', p_proximas));
  return v_n;
end;
$$;

-- ─── Prescrição: preserva as trocas ao salvar ───
create or replace function public.salvar_prescricao(p_plan_id uuid, p_doses jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_esperadas int;
  v_inseridas int;
  v_excesso record;
  v_travada record;
begin
  perform public.exigir_papel(array['admin', 'medico']);

  if exists (select 1 from public.plans where id = p_plan_id and status = 'encerrado') then
    raise exception 'Plano encerrado não pode ser alterado.';
  end if;

  v_esperadas := jsonb_array_length(coalesce(p_doses, '[]'::jsonb));

  delete from public.plan_doses where plan_id = p_plan_id and status = 'prevista';

  insert into public.plan_doses (
    plan_id, purchase_id, semana, sub_semana, dose, observacao,
    substituto_procedure_id, substituto_dose, substituto_unidade, troca_motivo, trocado_por, trocado_em
  )
  select p_plan_id, p.id, (d ->> 'semana')::int, coalesce((d ->> 'sub_semana')::int, 1),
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
    join public.plan_doses d on d.purchase_id = p.id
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

-- ─── Realizar: usa o substituto quando a dose foi trocada ───
create or replace function public.realizar_aplicacao(
  p_plan_id uuid,
  p_semana int,
  p_sub_semana int,
  p_data date,
  p_itens jsonb,
  p_observacoes text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan public.plans;
  v_app uuid;
  v_item jsonb;
  v_dose public.plan_doses;
  v_purchase public.plan_purchases;
  v_app_item uuid;
  v_comp record;
  v_qtd numeric;
  v_lot uuid;
  v_custo numeric;
  v_dose_real numeric;
  v_proc uuid;
  v_unidade text;
  v_prevista numeric;
  v_trocada boolean;
begin
  perform public.exigir_papel(array['admin', 'medico', 'enfermagem']);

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

  if jsonb_array_length(coalesce(p_itens, '[]'::jsonb)) = 0 then
    raise exception 'Nenhum item para aplicar.';
  end if;

  insert into public.applications (
    plan_id, patient_id, semana, sub_semana, data_aplicacao, status, enfermeiro_id, observacoes
  ) values (
    p_plan_id, v_plan.patient_id, p_semana, p_sub_semana, coalesce(p_data, current_date), 'concluida',
    auth.uid(), p_observacoes
  ) returning id into v_app;

  for v_item in select * from jsonb_array_elements(p_itens) loop
    select * into v_dose from public.plan_doses
     where id = (v_item ->> 'plan_dose_id')::uuid and plan_id = p_plan_id
     for update;
    if not found then raise exception 'Dose prescrita não encontrada.'; end if;
    if v_dose.status <> 'prevista' then raise exception 'Uma das doses já foi aplicada.'; end if;
    if v_dose.semana <> p_semana or v_dose.sub_semana <> p_sub_semana then
      raise exception 'Dose de outra semana enviada nesta aplicação.';
    end if;

    select * into v_purchase from public.plan_purchases where id = v_dose.purchase_id;
    v_trocada := v_dose.substituto_procedure_id is not null;
    v_proc := coalesce(v_dose.substituto_procedure_id, v_purchase.procedure_id);
    v_unidade := coalesce(v_dose.substituto_unidade, v_purchase.unidade_dose);
    v_prevista := case when v_trocada then coalesce(v_dose.substituto_dose, 1) else v_dose.dose end;
    v_dose_real := coalesce((v_item ->> 'dose_real')::numeric, v_prevista);
    if v_dose_real <= 0 then raise exception 'Dose real deve ser maior que zero.'; end if;

    insert into public.application_items (
      application_id, plan_dose_id, purchase_id, procedure_id, dose_prevista, dose_real, unidade,
      substituto, dose_original
    ) values (
      v_app, v_dose.id, v_purchase.id, v_proc, v_prevista, v_dose_real, v_unidade,
      v_trocada, case when v_trocada then v_dose.dose else null end
    ) returning id into v_app_item;

    update public.plan_doses set status = 'realizada' where id = v_dose.id;

    for v_comp in
      select pi.product_id, pi.quantidade_padrao, pr.unidade, pr.nome
        from public.procedure_items pi
        join public.products pr on pr.id = pi.product_id
       where pi.procedure_id = v_proc
    loop
      v_qtd := public.consumo_produto(v_comp.unidade, v_unidade, v_dose_real, v_comp.quantidade_padrao);
      continue when v_qtd <= 0;

      v_lot := nullif(v_item -> 'lotes' ->> v_comp.product_id::text, '')::uuid;
      if v_lot is null then
        select id into v_lot from public.stock_lots
         where product_id = v_comp.product_id and quantidade_atual >= v_qtd
           and (validade is null or validade >= current_date)
         order by validade nulls last, created_at
         limit 1;
        if v_lot is null then
          raise exception 'Sem lote com saldo para % (precisa de % %).', v_comp.nome, v_qtd, v_comp.unidade;
        end if;
      elsif not exists (select 1 from public.stock_lots where id = v_lot and product_id = v_comp.product_id) then
        raise exception 'O lote escolhido não é de %.', v_comp.nome;
      end if;

      v_custo := public._mover_lote(v_lot, v_qtd, 'saida', 'application', v_app, null);

      insert into public.application_consumptions (
        application_item_id, lot_id, product_id, quantidade, custo_unitario_snapshot
      ) values (v_app_item, v_lot, v_comp.product_id, v_qtd, v_custo);
    end loop;
  end loop;

  perform public.auditar('realizar_aplicacao', 'applications', v_app, null,
    jsonb_build_object('semana', p_semana, 'sub_semana', p_sub_semana));
  return v_app;
end;
$$;

-- Editar dose: usa a unidade gravada no item (vale para dose trocada também).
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
    select c.id, c.lot_id, c.quantidade, pi.quantidade_padrao, pr.unidade
      from public.application_consumptions c
      join public.products pr on pr.id = c.product_id
      join public.procedure_items pi on pi.procedure_id = v_item.procedure_id and pi.product_id = c.product_id
     where c.application_item_id = v_item.id
  loop
    v_nova_qtd := public.consumo_produto(v_cons.unidade, v_item.unidade, p_nova_dose, v_cons.quantidade_padrao);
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

revoke execute on function public.mover_dose(uuid, int, int, numeric) from public, anon;
revoke execute on function public.trocar_dose(uuid, uuid, text, boolean) from public, anon;
grant execute on function public.mover_dose(uuid, int, int, numeric) to authenticated;
grant execute on function public.trocar_dose(uuid, uuid, text, boolean) to authenticated;
