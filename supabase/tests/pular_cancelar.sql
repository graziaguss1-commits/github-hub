-- Testes de pular, desfazer, cancelar e reverter. Rodar só em banco local descartável (dados inventados).
\set ON_ERROR_STOP 1
create schema t;
create function t.ok(c boolean, nome text) returns void language plpgsql as $$
begin if c is not true then raise exception 'FALHOU: %', nome; end if; raise notice 'ok - %', nome; end $$;
create function t.erro(q text, trecho text, nome text) returns void language plpgsql as $$
begin
  begin execute q; exception when others then
    if position(trecho in sqlerrm) = 0 then raise exception 'FALHOU: % (erro: %)', nome, sqlerrm; end if;
    raise notice 'ok - %', nome; return;
  end;
  raise exception 'FALHOU: % (não deu erro)', nome;
end $$;
create function t.sem(p uuid) returns text language sql as $$
  select string_agg(semana||'.'||sub_semana||':'||dose, ' ' order by semana, sub_semana) from plan_doses where plan_id=p and status='prevista' $$;
create table t.v(k text primary key, id uuid);
create function t.g(x text) returns uuid language sql as $$ select id from t.v where k=x $$;
insert into auth.users(id,email) values ('00000000-0000-0000-0000-000000000001','a@exemplo.test');
set request.jwt.claims = '{"sub":"00000000-0000-0000-0000-000000000001"}';
select definir_senha_edicao('1234');
insert into products(id,nome,unidade) values ('00000000-0000-0000-0000-0000000000a1','PA','ui'),('00000000-0000-0000-0000-0000000000a2','Seringa','ampola');
select entrada_lote('00000000-0000-0000-0000-0000000000a1','L',null,10000,1), entrada_lote('00000000-0000-0000-0000-0000000000a2','S',null,1000,1);
insert into procedures(id,nome,forma_venda) values ('00000000-0000-0000-0000-0000000000b1','A','unidade'),('00000000-0000-0000-0000-0000000000b2','B','unidade');
insert into procedure_items(procedure_id,product_id,quantidade_padrao) values
 ('00000000-0000-0000-0000-0000000000b1','00000000-0000-0000-0000-0000000000a1',10),('00000000-0000-0000-0000-0000000000b1','00000000-0000-0000-0000-0000000000a2',1),
 ('00000000-0000-0000-0000-0000000000b2','00000000-0000-0000-0000-0000000000a1',20);
insert into patients(id,nome) values ('00000000-0000-0000-0000-0000000000c1','Ficticio');
-- cria orçamento aprovado com doses nas posições 'semana.sub'
create function t.novo(nome text, pos text[]) returns uuid language plpgsql as $$
declare q uuid; p uuid; c uuid;
begin
  insert into quotes(patient_id) values ('00000000-0000-0000-0000-0000000000c1') returning id into q;
  insert into quote_items(quote_id,procedure_id,descricao,vendido_por,quantidade,unidade_dose,dose_padrao,preco_unitario)
    values (q,'00000000-0000-0000-0000-0000000000b1','A','unidade',100,'ui',10,5);
  p := aprovar_orcamento(q, current_date); select id into c from plan_purchases where plan_id=p;
  perform salvar_prescricao(p,(select jsonb_agg(jsonb_build_object('purchase_id',c,'semana',split_part(x,'.',1),'sub_semana',split_part(x,'.',2),'dose',10)) from unnest(pos) x));
  insert into t.v values (nome,p),(nome||'q',q); return p;
end $$;
create function t.fazer(p uuid, s int, b int) returns uuid language sql as $$
  select realizar_aplicacao(p,s,b,current_date,(select jsonb_agg(jsonb_build_object('plan_dose_id',id)) from plan_doses where plan_id=p and semana=s and sub_semana=b and status='prevista')) $$;

select t.novo('a','{1.1,2.1,3.1}');
insert into t.v select 'a1', pular_semana(t.g('a'),1,1,'Foi viajar');
select t.ok(t.sem(t.g('a'))='2.1:10 3.1:10 4.1:10','pular simples empurra tudo uma semana');
select cancelar_aplicacao(t.g('a1'),'1234','engano');
select t.ok(t.sem(t.g('a'))='1.1:10 2.1:10 3.1:10','desfazer volta ao original');

select t.novo('b','{3.1,4.1,5.1}'); select t.fazer(t.g('b'),4,1);
insert into t.v select 'b1', pular_semana(t.g('b'),3,1,'x');
select t.ok(t.sem(t.g('b'))='5.1:10 6.1:10','pular salta a semana 4 já feita');
select cancelar_aplicacao(t.g('b1'),'1234','engano');
select t.ok(t.sem(t.g('b'))='3.1:10 5.1:10','desfazer com semana feita no meio');

select t.novo('c','{3.1,4.1,5.1}'); insert into t.v select 'c1', pular_semana(t.g('c'),3,1,'x');
select t.fazer(t.g('c'),4,1);
select t.erro($$select cancelar_aplicacao(t.g('c1'),'1234','x')$$,'já foi aplicada depois','não desfaz pulo se a dose já foi aplicada');

select t.novo('d','{3.1,4.1}'); insert into t.v select 'd1', pular_semana(t.g('d'),3,1,'x');
insert into t.v select 'd2', pular_semana(t.g('d'),4,1,'x');
select t.ok(t.sem(t.g('d'))='5.1:10 6.1:10','dois pulos seguidos');
select t.erro($$select cancelar_aplicacao(t.g('d1'),'1234','x')$$,'mais recente','só desfaz o último pulo');
select cancelar_aplicacao(t.g('d2'),'1234','x'); select cancelar_aplicacao(t.g('d1'),'1234','x');
select t.ok(t.sem(t.g('d'))='3.1:10 4.1:10','desfaz os dois na ordem');

select t.novo('e','{3.1,3.2,4.1}'); insert into t.v select 'e0', t.fazer(t.g('e'),3,1);
insert into t.v select 'e1', pular_semana(t.g('e'),3,2,'x');
select t.ok(t.sem(t.g('e'))='4.2:10 5.1:10','pular só a 2ª, com a 1ª feita');
select cancelar_aplicacao(t.g('e0'),'1234','x'); select cancelar_aplicacao(t.g('e1'),'1234','x');
select t.ok(t.sem(t.g('e'))='3.1:10 3.2:10 4.1:10','desfaz a 2ª mesmo com a 1ª pendente');

-- prescrição salva depois do pulo não quebra o desfazer
select t.novo('f','{1.1,2.1}'); insert into t.v select 'f1', pular_semana(t.g('f'),1,1,'x');
select salvar_prescricao(t.g('f'),(select jsonb_agg(jsonb_build_object('id',id,'purchase_id',purchase_id,'semana',semana,'dose',dose)) from plan_doses where plan_id=t.g('f')));
select cancelar_aplicacao(t.g('f1'),'1234','x');
select t.ok(t.sem(t.g('f'))='1.1:10 2.1:10','desfaz pulo mesmo após salvar a prescrição');

-- pulo antigo (sem movimentos)
select t.novo('g','{1.1,2.1}'); insert into t.v select 'g1', pular_semana(t.g('g'),1,1,'x'); update applications set movimentos=null where id=t.g('g1');
select cancelar_aplicacao(t.g('g1'),'1234','x'); select t.ok(t.sem(t.g('g'))='1.1:10 2.1:10','desfaz pulo antigo');

update plans set status='pausado' where id=t.g('g');
select t.erro($$select pular_semana(t.g('g'),1,1,'x')$$,'não está ativo','plano pausado não pula');
select t.erro($$select pular_semana(t.g('f'),9,1,'x')$$,'Não há medicação','semana vazia não pula');

-- cancelar e reverter orçamento
select t.novo('h','{1.1,2.1,3.1}'); insert into t.v select 'h1', t.fazer(t.g('h'),1,1);
select t.erro($$select cancelar_orcamento(t.g('hq'),'x','errada')$$,'incorreta','senha errada não cancela');
select cancelar_orcamento(t.g('hq'),'Questão financeira','1234');
select t.ok((select status from plans where id=t.g('h'))='encerrado' and t.sem(t.g('h')) is null,'cancelar encerra e tira as previstas');
select t.ok((select prescrito=10 and aplicado=10 from v_saldo_compra where plan_id=t.g('h')),'saldo ignora dose cancelada');
select t.ok((select semanas_previstas=1 and semanas_realizadas=1 from v_progresso_plano where plan_id=t.g('h')),'progresso ignora dose cancelada');
select t.erro($$select mudar_status_plano(t.g('h'),'ativo')$$,'Reverta','não reabre plano de orçamento cancelado');
select cancelar_aplicacao(t.g('h1'),'1234','x');
select t.ok(t.sem(t.g('h')) is null,'cancelar aplicação com orçamento cancelado não deixa dose pendente');
select t.erro($$select reverter_orcamento(t.g('hq'))$$,'incorreta','reverter exige senha');
select t.ok(reverter_orcamento(t.g('hq'),'1234')=3,'reverter devolve as doses');
select t.ok(t.sem(t.g('h'))='1.1:10 2.1:10 3.1:10' and (select status from plans where id=t.g('h'))='ativo' and (select status from quotes where id=t.g('hq'))='aprovado','tudo volta como era');

insert into quotes(id,patient_id,status) values ('00000000-0000-0000-0000-0000000000d1','00000000-0000-0000-0000-0000000000c1','enviado');
select marcar_orcamento_perdido('00000000-0000-0000-0000-0000000000d1','caro'); select reverter_orcamento('00000000-0000-0000-0000-0000000000d1');
select t.ok((select status from quotes where id='00000000-0000-0000-0000-0000000000d1')='enviado','reabre perdido');

select t.erro($$select mudar_status_plano(t.g('h'),'encerrado')$$,'motivo','encerrar pede motivo');
select mudar_status_plano(t.g('h'),'encerrado','fim'); select mudar_status_plano(t.g('h'),'ativo');
select t.ok((select status='ativo' and motivo_status is null from plans where id=t.g('h')),'encerra e reabre');

-- editar dose com produto fora da composição; estoque confere no fim
select t.novo('i','{1.1}'); insert into t.v select 'i1', t.fazer(t.g('i'),1,1);
delete from procedure_items where procedure_id='00000000-0000-0000-0000-0000000000b1';
select editar_dose_aplicacao((select id from application_items where application_id=t.g('i1')),25,'1234','x');
select t.ok((select sum(c.quantidade) filter (where p.unidade='ui')=25 and sum(c.quantidade) filter (where p.unidade='ampola')=1 from application_consumptions c join products p on p.id=c.product_id join application_items i on i.id=c.application_item_id where i.application_id=t.g('i1')),'editar ajusta UI e preserva a seringa');
select t.ok((select 10000-sum(quantidade_atual) from stock_lots l join products p on p.id=l.product_id where unidade='ui')=(select sum(c.quantidade) from application_consumptions c join application_items i on i.id=c.application_item_id join applications a on a.id=i.application_id join products p on p.id=c.product_id where a.status='concluida' and p.unidade='ui'),'estoque bate com o aplicado');

-- trocar medicação após substituição: conta 10 (original), não 20
select t.novo('j','{1.1,2.1}'); select trocar_dose((select id from plan_doses where plan_id=t.g('j') and semana=1),'00000000-0000-0000-0000-0000000000b2','x',false); select t.fazer(t.g('j'),1,1);
select trocar_medicacao(t.g('jq'),(select id from plan_purchases where plan_id=t.g('j')),'00000000-0000-0000-0000-0000000000b2',20,'ui',20,'x');
select t.ok((select contratado from plan_purchases where plan_id=t.g('j') and procedure_id='00000000-0000-0000-0000-0000000000b1')=10,'troca de item conta a dose original');
select 'TODOS OS TESTES PASSARAM' as resultado;
