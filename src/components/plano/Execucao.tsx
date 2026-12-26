import { useMutation } from "@tanstack/react-query";
import { addDays, format, parseISO } from "date-fns";
import { ArrowRight, Check, CheckCircle2, Pencil, Repeat, SkipForward, Syringe, Undo2 } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { Campo, Seletor, Vazio } from "@/components/app/campos";
import { Confirmar } from "@/components/app/Confirmar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { usePode } from "@/lib/auth";
import { data, dataCurta, diasAte, hojeISO, inicioDaSemana, num, qtd, rotuloSemana } from "@/lib/format";
import { useComposicao, useLotesComSaldo, usePerfis, useProcedimentos, useProdutos } from "@/lib/queries";
import { MOTIVOS_PULO } from "@/lib/motivos";
import { check, supabase } from "@/lib/supabase";
import type { Application, Plan, PlanDose } from "@/lib/types";

import { MoverDose, TrocarDose } from "./AcoesDose";
import { chaveSemana, consumoProduto, useRecarregarPlano, type DadosPlano } from "./dados";

/** "dose 2 de 7" para doses repetidas do mesmo item na semana; vazio quando há uma só. */
function numerar<T extends { purchase_id: string }>(lista: T[]): (t: T) => string {
  const total = new Map<string, number>();
  for (const t of lista) total.set(t.purchase_id, (total.get(t.purchase_id) ?? 0) + 1);
  const pos = new Map<T, number>();
  const visto = new Map<string, number>();
  for (const t of lista) {
    const n = (visto.get(t.purchase_id) ?? 0) + 1;
    visto.set(t.purchase_id, n);
    pos.set(t, n);
  }
  return (t) => {
    const n = total.get(t.purchase_id) ?? 1;
    return n > 1 ? `dose ${pos.get(t)} de ${n}` : "";
  };
}

function NumeroDose({ texto }: { texto: string }) {
  if (!texto) return null;
  return (
    <span className="ml-2 inline-flex rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
      {texto}
    </span>
  );
}

type Semana = {
  semana: number;
  sub: number;
  doses: PlanDose[];
  app: Application | undefined;
};

export function Execucao({ plano, dados }: { plano: Plan; dados: DadosPlano }) {
  const pode = usePode("admin", "medico", "enfermagem");
  const { data: procs = [] } = useProcedimentos();
  const { data: produtos = [] } = useProdutos();
  const { data: perfis = [] } = usePerfis();
  const [mover, setMover] = useState<PlanDose | null>(null);
  const [realizarChave, setRealizarChave] = useState<string | null>(null);
  const [pular, setPular] = useState<Semana | null>(null);
  const [editar, setEditar] = useState<Semana | null>(null);
  const [cancelar, setCancelar] = useState<Application | null>(null);

  // Semanas (com suas sub-semanas) em ordem.
  const semanas = useMemo(() => {
    const mapa = new Map<string, Semana>();
    const pegar = (semana: number, sub: number) => {
      const k = chaveSemana(semana, sub);
      let s = mapa.get(k);
      if (!s) {
        s = { semana, sub, doses: [], app: undefined };
        mapa.set(k, s);
      }
      return s;
    };
    for (const d of dados.doses) pegar(d.semana, d.sub_semana).doses.push(d);
    for (const a of dados.aplicacoes) {
      if (a.status === "cancelada") continue;
      pegar(a.semana, a.sub_semana).app = a;
    }
    const porSemana = new Map<number, Semana[]>();
    for (const s of mapa.values()) porSemana.set(s.semana, [...(porSemana.get(s.semana) ?? []), s]);
    return [...porSemana.entries()]
      .sort(([a], [b]) => a - b)
      .map(([semana, subs]) => ({ semana, subs: subs.sort((a, b) => a.sub - b.sub) }));
  }, [dados]);

  const nomeCompra = (purchaseId: string) => {
    const c = dados.compras.find((x) => x.id === purchaseId);
    return procs.find((p) => p.id === c?.procedure_id)?.nome ?? "…";
  };
  const nomeProc = (id: string) => procs.find((p) => p.id === id)?.nome ?? "…";
  // Dose trocada aparece como "Nova (troca de Original)".
  const nomeDose = (d: PlanDose) =>
    d.substituto_procedure_id ? `${nomeProc(d.substituto_procedure_id)} (troca de ${nomeCompra(d.purchase_id)})` : nomeCompra(d.purchase_id);
  const nomeItem = (i: { procedure_id: string; purchase_id: string; substituto: boolean }) =>
    i.substituto ? `${nomeProc(i.procedure_id)} (troca de ${nomeCompra(i.purchase_id)})` : nomeCompra(i.purchase_id);
  const unidadeCompra = (purchaseId: string) => dados.compras.find((x) => x.id === purchaseId)?.unidade_dose;
  const nomePerfil = (id: string | null) => perfis.find((p) => p.id === id)?.nome ?? "—";
  const nomeProduto = (id: string) => produtos.find((p) => p.id === id);

  function situacao(s: Semana): "realizada" | "pulada" | "bloqueada" | "atrasada" | "a_realizar" {
    if (s.app?.status === "concluida") return "realizada";
    if (s.app?.status === "pulada") return "pulada";
    if (plano.status !== "ativo") return "bloqueada";
    const fim = addDays(inicioDaSemana(plano.inicio, s.semana), 6);
    return (diasAte(format(fim, "yyyy-MM-dd")) ?? 0) < 0 ? "atrasada" : "a_realizar";
  }

  // Pular só faz sentido na semana atrasada ou na próxima (igual ao NutroClinic).
  const pendentes = semanas.flatMap((x) => x.subs).filter((s) => !s.app && s.doses.length > 0);
  const proxima = pendentes[0];
  const podePular = (s: Semana) => situacao(s) === "atrasada" || s.semana === proxima?.semana;
  const canceladasDe = (s: Semana) =>
    dados.aplicacoes.filter((a) => a.status === "cancelada" && a.semana === s.semana && a.sub_semana === s.sub);

  if (semanas.length === 0) return <Vazio>Nenhuma semana prescrita ainda.</Vazio>;

  return (
    <div className="grid gap-2.5">
      {semanas.map(({ semana, subs }) => {
        const ini = inicioDaSemana(plano.inicio, semana);
        const sits = subs.map(situacao);
        const tudoFeito = sits.every((x) => x === "realizada" || x === "pulada");
        const algumAtraso = sits.includes("atrasada");
        const dividida = subs.length > 1;

        return (
          <div key={semana} className="cartao px-5 py-4">
            <div className="flex gap-3">
              <div
                className={`flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-medium ${
                  tudoFeito
                    ? "bg-[var(--sucesso)] text-white"
                    : algumAtraso
                      ? "bg-[var(--erro)]/10 text-[var(--erro)]"
                      : "bg-muted text-muted-foreground"
                }`}
              >
                {tudoFeito ? <CheckCircle2 className="size-4" /> : semana}
              </div>

              <div className="min-w-0 flex-1">
                <div className="mb-1 flex flex-wrap items-center gap-2">
                  <span className="font-semibold">Semana {semana}</span>
                  <span className="text-xs text-muted-foreground">
                    {dataCurta(ini)} a {dataCurta(addDays(ini, 6))}
                  </span>
                  {ini <= new Date() && new Date() < addDays(ini, 7) && plano.status === "ativo" && (
                    <span className="rounded-full bg-primary px-2.5 py-0.5 text-xs font-semibold text-primary-foreground">
                      Esta semana
                    </span>
                  )}
                  {dividida && (
                    <span className="rounded-full bg-[var(--info)]/10 px-2.5 py-0.5 text-xs font-semibold text-[var(--info)]">
                      Dividida em {subs.length} aplicações
                    </span>
                  )}
                </div>

                <div className={dividida ? "grid gap-3" : ""}>
                  {subs.map((s, idx) => {
                    const sit = sits[idx] ?? "a_realizar";
                    const itensApp = s.app ? dados.itens.filter((i) => i.application_id === s.app?.id) : [];
                    return (
                      <div
                        key={s.sub}
                        className={dividida ? "flex flex-wrap items-start justify-between gap-3 rounded-lg bg-muted/40 p-3" : "flex flex-wrap items-start justify-between gap-3"}
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          {dividida && (
                            <p className="flex items-center gap-2 font-medium">
                              {s.sub}ª aplicação
                              <span className="rounded-full border border-[var(--info)]/40 px-2 py-0.5 text-xs font-semibold text-[var(--info)]">
                                {s.sub}/{subs.length}
                              </span>
                            </p>
                          )}
                          {sit === "realizada"
                            ? itensApp.map((i, _k, todos) => {
                                const consumos = dados.consumos.filter((c) => c.application_item_id === i.id);
                                return (
                                  <p key={i.id}>
                                    <span className="font-semibold">{nomeItem(i)}</span>
                                    <span className="text-muted-foreground">
                                      {" — "}
                                      {consumos.length
                                        ? consumos
                                            .map((c) => {
                                              const pr = nomeProduto(c.product_id);
                                              return `${pr?.nome ?? ""} ${qtd(c.quantidade, pr?.unidade)}`;
                                            })
                                            .join(" + ")
                                        : qtd(i.dose_real, i.unidade)}
                                      {i.dose_real !== i.dose_prevista && ` (previsto ${qtd(i.dose_prevista, i.unidade)})`}
                                    </span>
                                    <NumeroDose texto={numerar(todos)(i)} />
                                  </p>
                                );
                              })
                            : (sit === "pulada" ? [] : s.doses).map((d, _k, todos) => {
                                const obs = dados.compras.find((c) => c.id === d.purchase_id)?.observacao;
                                return (
                                  <div key={d.id}>
                                    <p>
                                      <span className="font-semibold">{nomeDose(d)}</span>
                                      <span className="text-muted-foreground">
                                        {" — "}
                                        {d.substituto_procedure_id
                                          ? qtd(d.substituto_dose, d.substituto_unidade ?? undefined)
                                          : qtd(d.dose, unidadeCompra(d.purchase_id))}
                                      </span>
                                      <NumeroDose texto={numerar(todos)(d)} />
                                    </p>
                                    {d.troca_motivo && (
                                      <p className="text-xs italic text-muted-foreground">Troca: {d.troca_motivo}</p>
                                    )}
                                    {d.observacao && <p className="text-xs italic text-muted-foreground">{d.observacao}</p>}
                                    {obs && <p className="text-xs italic text-muted-foreground">{obs}</p>}
                                  </div>
                                );
                              })}
                          {sit === "realizada" && s.app && (
                            <p className="text-xs text-[var(--sucesso)]">
                              Aplicada em {data(s.app.data_aplicacao)} · {format(parseISO(s.app.created_at), "HH:mm")} · por{" "}
                              {nomePerfil(s.app.enfermeiro_id)}
                            </p>
                          )}
                          {s.app?.observacoes && (
                            <p className="text-xs italic text-muted-foreground">
                              {sit === "pulada" ? "Motivo: " : ""}
                              {s.app.observacoes}
                            </p>
                          )}

                          {s.app &&
                            s.doses
                              .filter((d) => d.status === "prevista")
                              .map((d) => (
                                <p
                                  key={d.id}
                                  className="flex flex-wrap items-center gap-2 rounded-[12px] bg-[var(--atencao)]/10 px-3 py-1.5 text-sm text-[var(--atencao)]"
                                >
                                  Ficou pendente aqui: <strong>{nomeDose(d)}</strong>
                                  {pode && plano.status !== "encerrado" && (
                                    <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => setMover(d)}>
                                      <ArrowRight /> Mover para outra semana
                                    </Button>
                                  )}
                                </p>
                              ))}
                          {canceladasDe(s).map((a) => (
                            <p key={a.id} className="text-xs text-muted-foreground">
                              {dados.itens.some((i) => i.application_id === a.id)
                                ? `Aplicação de ${data(a.data_aplicacao)} cancelada`
                                : "Pulo desfeito"}
                              {a.cancelado_em && ` em ${format(parseISO(a.cancelado_em), "dd/MM/yyyy")}`} por{" "}
                              {nomePerfil(a.cancelado_por)}
                              {a.cancelamento_motivo && ` · ${a.cancelamento_motivo}`}
                            </p>
                          ))}

                          {pode && (
                            <div className="flex flex-wrap gap-1.5 pt-1 [&_button]:h-7 [&_button]:px-2.5 [&_button]:text-xs">
                              {(sit === "a_realizar" || sit === "atrasada") && s.doses.length > 0 && (
                                <>
                                  <Button size="sm" onClick={() => setRealizarChave(chaveSemana(s.semana, s.sub))}>
                                    <Syringe /> Realizar
                                  </Button>
                                  {podePular(s) && (
                                    <Button size="sm" variant="outline" onClick={() => setPular(s)}>
                                      <SkipForward /> Pular
                                    </Button>
                                  )}
                                </>
                              )}
                              {sit === "realizada" && (
                                <>
                                  <Button size="sm" variant="outline" onClick={() => setEditar(s)}>
                                    <Pencil /> Editar
                                  </Button>
                                  <Button size="sm" variant="ghost" onClick={() => s.app && setCancelar(s.app)}>
                                    <Undo2 /> Cancelar
                                  </Button>
                                </>
                              )}
                              {sit === "pulada" && (
                                <Button size="sm" variant="ghost" onClick={() => s.app && setCancelar(s.app)}>
                                  <Undo2 /> Desfazer
                                </Button>
                              )}
                            </div>
                          )}
                        </div>
                        <StatusSemana sit={sit} atraso={sit === "atrasada" ? -(diasAte(format(addDays(ini, 6), "yyyy-MM-dd")) ?? 0) : 0} />
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        );
      })}

      {realizarChave && (() => {
        const atual = semanas.flatMap((x) => x.subs).find((x) => chaveSemana(x.semana, x.sub) === realizarChave);
        return atual ? (
          <Realizar
            plano={plano}
            dados={dados}
            atrasada={situacao(atual) === "atrasada"}
            semana={{ ...atual, doses: atual.doses.filter((d) => d.status === "prevista") }}
            nomeDose={nomeDose}
            fechar={() => setRealizarChave(null)}
          />
        ) : null;
      })()}
      {mover && <MoverDose plano={plano} dados={dados} dose={mover} nome={nomeDose(mover)} fechar={() => setMover(null)} />}
      {pular && <Pular plano={plano} dados={dados} semana={pular} fechar={() => setPular(null)} />}
      {editar && <Editar dados={dados} semana={editar} nomeItem={nomeItem} fechar={() => setEditar(null)} />}
      {cancelar && <Cancelar app={cancelar} dados={dados} fechar={() => setCancelar(null)} />}
    </div>
  );
}

function StatusSemana({
  sit,
  atraso,
}: {
  sit: "realizada" | "pulada" | "bloqueada" | "atrasada" | "a_realizar";
  atraso: number;
}) {
  const cfg = {
    realizada: { texto: "Realizada", cls: "border-transparent bg-[var(--sucesso)]/10 text-[var(--sucesso)]" },
    pulada: { texto: "Pulada", cls: "border-transparent bg-[var(--atencao)]/10 text-[var(--atencao)]" },
    bloqueada: { texto: "Bloqueada", cls: "border-transparent bg-muted text-muted-foreground" },
    atrasada: { texto: `${atraso} ${atraso === 1 ? "dia" : "dias"} de atraso`, cls: "border-transparent bg-[var(--erro)]/10 text-[var(--erro)]" },
    a_realizar: { texto: "A realizar", cls: "border-transparent bg-[var(--info)]/10 text-[var(--info)]" },
  }[sit];
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${cfg.cls}`}>
      {sit === "realizada" && <CheckCircle2 className="size-3.5" />}
      {cfg.texto}
    </span>
  );
}

// ─── Realizar ───────────────────────────────────────────────

// base = dose prevista quando a pessoa digitou; se a dose for movida ou trocada depois, o digitado não vale mais.
type ItemForm = { dose_real: string; base: number; lotes: Record<string, string> };

function Realizar({
  plano,
  dados,
  semana,
  atrasada,
  nomeDose,
  fechar,
}: {
  plano: Plan;
  dados: DadosPlano;
  semana: Semana;
  atrasada: boolean;
  nomeDose: (d: PlanDose) => string;
  fechar: () => void;
}) {
  const recarregar = useRecarregarPlano();
  const [motivoAtraso, setMotivoAtraso] = useState("");
  const [mover, setMover] = useState<PlanDose | null>(null);
  const [trocar, setTrocar] = useState<PlanDose | null>(null);
  const prevista = (d: PlanDose) => (d.substituto_procedure_id ? (d.substituto_dose ?? 1) : d.dose);
  const { data: comp = [] } = useComposicao();
  const { data: produtos = [] } = useProdutos();
  const { data: lotes = [] } = useLotesComSaldo();
  const [dataApl, setDataApl] = useState(hojeISO());
  const [obs, setObs] = useState("");
  const [form, setForm] = useState<Record<string, ItemForm>>({});

  // Consumo por dose e produto, com o lote sugerido pela validade mais próxima (FEFO).
  const numerarDoses = numerar(semana.doses);
  const linhas = semana.doses.map((d) => {
    const compra = dados.compras.find((c) => c.id === d.purchase_id);
    // Dose trocada: composição, unidade e dose vêm da medicação nova.
    const procId = d.substituto_procedure_id ?? compra?.procedure_id;
    const unidade = d.substituto_unidade ?? compra?.unidade_dose;
    const digitado = form[d.id];
    const f =
      digitado?.base === prevista(d)
        ? digitado
        : { dose_real: String(prevista(d)), base: prevista(d), lotes: digitado?.lotes ?? {} };
    const doseReal = num(f.dose_real);
    const produtosDaDose = comp
      .filter((c) => c.procedure_id === procId)
      .map((c) => {
        const prod = produtos.find((p) => p.id === c.product_id);
        const consumo = prod && unidade ? consumoProduto(prod.unidade, unidade, doseReal, c.quantidade_padrao) : 0;
        const opcoes = lotes.filter(
          (l) => l.product_id === c.product_id && (l.validade === null || (diasAte(l.validade) ?? 0) >= 0),
        );
        const sugerido = opcoes.find((l) => l.quantidade_atual >= consumo) ?? opcoes[0];
        const escolhido = opcoes.find((l) => l.id === f.lotes[c.product_id]) ?? sugerido;
        return { prod, consumo, opcoes, escolhido };
      });
    return { dose: d, unidade, f, produtosDaDose };
  });

  // Mesmo lote usado por mais de uma dose: soma antes de conferir saldo.
  const usoPorLote = new Map<string, number>();
  for (const l of linhas)
    for (const p of l.produtosDaDose)
      if (p.escolhido) usoPorLote.set(p.escolhido.id, (usoPorLote.get(p.escolhido.id) ?? 0) + p.consumo);
  const faltas = [...usoPorLote.entries()]
    .map(([id, uso]) => ({ lote: lotes.find((l) => l.id === id), uso }))
    .filter(({ lote, uso }) => lote && lote.quantidade_atual < uso);
  const semLote = linhas.some((l) => l.produtosDaDose.some((p) => p.consumo > 0 && !p.escolhido));

  const salvar = useMutation({
    mutationFn: async () =>
      check(
        await supabase.rpc("realizar_aplicacao", {
          p_plan_id: plano.id,
          p_semana: semana.semana,
          p_sub_semana: semana.sub,
          p_data: dataApl,
          p_observacoes: [atrasada ? `[Atraso: ${motivoAtraso.trim()}]` : "", obs.trim()].filter(Boolean).join(" ") || null,
          p_itens: linhas.map((l) => ({
            plan_dose_id: l.dose.id,
            dose_real: num(l.f.dose_real),
            lotes: Object.fromEntries(
              l.produtosDaDose.filter((p) => p.prod && p.escolhido).map((p) => [p.prod?.id, p.escolhido?.id]),
            ),
          })),
        }),
      ),
    onSuccess: () => {
      toast.success("Aplicação registrada e estoque baixado.");
      recarregar();
      fechar();
    },
    onError: (e) => toast.error(e.message),
  });

  const outraNoDia = dados.aplicacoes.find((a) => a.status === "concluida" && a.data_aplicacao === dataApl);
  const setItem = (id: string, f: ItemForm) => setForm((x) => ({ ...x, [id]: f }));

  return (
    <Dialog open onOpenChange={(o) => !o && fechar()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Realizar · {rotuloSemana(semana.semana, semana.sub)}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-4">
          {linhas.length === 0 && (
            <p className="rounded-[12px] bg-muted p-3 text-sm text-muted-foreground">
              Nenhuma medicação ficou nesta semana. Traga uma de outra semana ou volte.
            </p>
          )}
          {linhas.map(({ dose, unidade, f, produtosDaDose }) => (
            <div key={dose.id} className="rounded-[16px] border bg-card p-4">
              <div className="mb-2 flex flex-wrap items-end gap-3">
                <div className="flex-1">
                  <p className="font-medium">
                    {nomeDose(dose)}
                    <NumeroDose texto={numerarDoses(dose)} />
                  </p>
                  <p className="text-xs text-muted-foreground">Dose prevista: {qtd(prevista(dose), unidade)}</p>
                  <div className="mt-1 flex gap-1">
                    <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setMover(dose)}>
                      <ArrowRight /> Mover
                    </Button>
                    <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setTrocar(dose)}>
                      <Repeat /> Trocar
                    </Button>
                  </div>
                </div>
                <Campo label="Dose real" className="w-28">
                  <Input
                    inputMode="decimal"
                    value={f.dose_real}
                    onChange={(e) => setItem(dose.id, { ...f, dose_real: e.target.value })}
                  />
                </Campo>
              </div>
              {produtosDaDose.length === 0 && (
                <p className="text-xs text-muted-foreground">Sem composição cadastrada: não baixa estoque.</p>
              )}
              {produtosDaDose.map((p) =>
                p.prod ? (
                  <div key={p.prod.id} className="mt-2 grid gap-1">
                    <p className="text-sm">
                      {p.prod.nome}: consome <strong>{qtd(p.consumo, p.prod.unidade)}</strong>
                    </p>
                    {p.opcoes.length === 0 ? (
                      <p className="text-sm text-destructive">Sem lote válido com saldo.</p>
                    ) : (
                      <Seletor
                        value={p.escolhido?.id ?? ""}
                        onChange={(e) => setItem(dose.id, { ...f, lotes: { ...f.lotes, [p.prod?.id ?? ""]: e.target.value } })}
                      >
                        {p.opcoes.map((l) => (
                          <option key={l.id} value={l.id}>
                            Lote {l.lote} · saldo {qtd(l.quantidade_atual, p.prod?.unidade)} · val. {data(l.validade)}
                            {l.fornecedor ? ` · ${l.fornecedor}` : ""}
                          </option>
                        ))}
                      </Seletor>
                    )}
                  </div>
                ) : null,
              )}
            </div>
          ))}

          {faltas.length > 0 && (
            <div className="rounded-md bg-red-50 p-3 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
              {faltas.map(({ lote, uso }) => (
                <p key={lote?.id}>
                  Lote {lote?.lote} não tem saldo: tem {qtd(lote?.quantidade_atual)}, precisa de {qtd(uso)}, faltam{" "}
                  {qtd(uso - (lote?.quantidade_atual ?? 0))}.
                </p>
              ))}
            </div>
          )}

          <TrazerDose plano={plano} dados={dados} semana={semana} nomeDose={nomeDose} />

          <div className="grid grid-cols-2 gap-3">
            <Campo label="Data da aplicação">
              <Input type="date" value={dataApl} onChange={(e) => setDataApl(e.target.value)} />
            </Campo>
          </div>
          {outraNoDia && (
            <p className="rounded-[12px] bg-[var(--atencao)]/10 p-3 text-sm text-[var(--atencao)]">
              Este tratamento já tem {rotuloSemana(outraNoDia.semana, outraNoDia.sub_semana).toLowerCase()} realizada em{" "}
              {data(dataApl)}. Confira se é isso mesmo.
            </p>
          )}
          {atrasada && (
            <Campo label="Motivo do atraso *">
              <Input
                value={motivoAtraso}
                onChange={(e) => setMotivoAtraso(e.target.value)}
                placeholder="Informe o motivo do atraso desta aplicação"
              />
            </Campo>
          )}
          <Campo label="Observações">
            <Textarea value={obs} onChange={(e) => setObs(e.target.value)} rows={2} />
          </Campo>
          <p className="text-xs text-muted-foreground">
            O saldo é conferido de novo no banco no momento de gravar. Se faltar, nada é gravado.
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={fechar}>
            Voltar
          </Button>
          <Button
            onClick={() => salvar.mutate()}
            disabled={salvar.isPending || faltas.length > 0 || semLote || linhas.length === 0 || (atrasada && !motivoAtraso.trim())}
          >
            <Check /> Confirmar aplicação
          </Button>
        </DialogFooter>
        {mover && <MoverDose plano={plano} dados={dados} dose={mover} nome={nomeDose(mover)} fechar={() => setMover(null)} />}
        {trocar && <TrocarDose dados={dados} dose={trocar} nome={nomeDose(trocar)} fechar={() => setTrocar(null)} />}
      </DialogContent>
    </Dialog>
  );
}

/** Puxa para esta semana uma dose que estava prevista em outra semana ainda não feita. */
function TrazerDose({
  plano,
  dados,
  semana,
  nomeDose,
}: {
  plano: Plan;
  dados: DadosPlano;
  semana: Semana;
  nomeDose: (d: PlanDose) => string;
}) {
  const recarregar = useRecarregarPlano();
  const [escolha, setEscolha] = useState("");
  const feitas = new Set(
    dados.aplicacoes
      .filter((a) => a.status === "concluida" || a.status === "pulada")
      .map((a) => chaveSemana(a.semana, a.sub_semana)),
  );
  const outras = dados.doses
    .filter(
      (d) =>
        d.status === "prevista" &&
        !(d.semana === semana.semana && d.sub_semana === semana.sub) &&
        !feitas.has(chaveSemana(d.semana, d.sub_semana)),
    )
    .sort((a, b) => a.semana - b.semana || a.sub_semana - b.sub_semana);

  const trazer = useMutation({
    mutationFn: async () =>
      check(await supabase.rpc("mover_dose", { p_dose_id: escolha, p_semana: semana.semana, p_sub_semana: semana.sub, p_quantidade: null })),
    onSuccess: () => {
      toast.success("Dose trazida para esta semana.");
      setEscolha("");
      recarregar();
    },
    onError: (e) => toast.error(e.message),
  });

  if (outras.length === 0 || plano.status === "encerrado") return null;
  return (
    <div className="flex flex-wrap items-end gap-2 rounded-[12px] border border-dashed p-3">
      <Campo label="Trazer medicação de outra semana" className="min-w-64 flex-1">
        <Seletor value={escolha} onChange={(e) => setEscolha(e.target.value)}>
          <option value="">Escolha…</option>
          {outras.map((d) => (
            <option key={d.id} value={d.id}>
              {rotuloSemana(d.semana, d.sub_semana)} — {nomeDose(d)} ·{" "}
              {d.substituto_procedure_id ? qtd(d.substituto_dose, d.substituto_unidade ?? undefined) : qtd(d.dose)}
            </option>
          ))}
        </Seletor>
      </Campo>
      <Button type="button" variant="outline" onClick={() => trazer.mutate()} disabled={!escolha || trazer.isPending}>
        Trazer
      </Button>
    </div>
  );
}

// ─── Pular ──────────────────────────────────────────────────

function Pular({ plano, dados, semana, fechar }: { plano: Plan; dados: DadosPlano; semana: Semana; fechar: () => void }) {
  const recarregar = useRecarregarPlano();
  const salvar = useMutation({
    mutationFn: async (motivo: string) =>
      check(
        await supabase.rpc("pular_semana", {
          p_plan_id: plano.id,
          p_semana: semana.semana,
          p_sub_semana: semana.sub,
          p_motivo: motivo,
        }),
      ),
    onSuccess: () => {
      toast.success("Semana pulada. As seguintes andaram.");
      recarregar();
      fechar();
    },
    onError: (e) => toast.error(e.message),
  });
  const outraPendente = dados.doses.some(
    (d) => d.status === "prevista" && d.semana === semana.semana && d.sub_semana !== semana.sub,
  );

  return (
    <Confirmar
      titulo={`Pular ${rotuloSemana(semana.semana, semana.sub)}`}
      descricao={
        <div className="grid gap-2">
          <p>
            A dose não se perde: ela e todas as seguintes andam para a próxima semana livre. Semanas já feitas ficam onde estão,
            e a semana pulada não conta no progresso.
          </p>
          {outraPendente && (
            <p className="rounded-[12px] bg-[var(--atencao)]/10 p-3 text-[var(--atencao)]">
              Esta semana tem duas aplicações pendentes, e as duas andam juntas. Para adiar só uma medicação, use Realizar → Mover.
            </p>
          )}
        </div>
      }
      pedirMotivo
      motivos={MOTIVOS_PULO}
      textoBotao="Pular semana"
      carregando={salvar.isPending}
      onConfirmar={({ motivo }) => salvar.mutate(motivo)}
      fechar={fechar}
    />
  );
}

// ─── Editar dose (com senha) ────────────────────────────────

function Editar({
  dados,
  semana,
  nomeItem,
  fechar,
}: {
  dados: DadosPlano;
  semana: Semana;
  nomeItem: (i: { procedure_id: string; purchase_id: string; substituto: boolean }) => string;
  fechar: () => void;
}) {
  const recarregar = useRecarregarPlano();
  const itens = dados.itens.filter((i) => i.application_id === semana.app?.id);
  const numerarItens = numerar(itens);
  const [doses, setDoses] = useState<Record<string, string>>(() =>
    Object.fromEntries(itens.map((i) => [i.id, String(i.dose_real)])),
  );
  const [senha, setSenha] = useState("");
  const [motivo, setMotivo] = useState("");

  const mudados = itens.filter((i) => num(doses[i.id]) !== i.dose_real);

  const salvar = useMutation({
    mutationFn: async () => {
      for (const i of mudados) {
        check(
          await supabase.rpc("editar_dose_aplicacao", {
            p_application_item_id: i.id,
            p_nova_dose: num(doses[i.id]),
            p_senha: senha,
            p_motivo: motivo.trim(),
          }),
        );
      }
    },
    onSuccess: () => {
      toast.success("Dose corrigida e estoque ajustado.");
      recarregar();
      fechar();
    },
    onError: (e) => {
      toast.error(e.message);
      recarregar();
    },
  });

  return (
    <Dialog open onOpenChange={(o) => !o && fechar()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Editar · {rotuloSemana(semana.semana, semana.sub)}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3">
          {itens.map((i) => (
            <div key={i.id} className="flex items-end gap-3">
              <p className="flex-1 text-sm">
                {nomeItem(i)}
                <NumeroDose texto={numerarItens(i)} />
              </p>
              <Campo label={`Dose real (${qtd(i.dose_real, i.unidade)})`} className="w-40">
                <Input
                  inputMode="decimal"
                  value={doses[i.id] ?? ""}
                  onChange={(e) => setDoses({ ...doses, [i.id]: e.target.value })}
                />
              </Campo>
            </div>
          ))}
          <p className="text-xs text-muted-foreground">
            Aumentou a dose, sai mais do mesmo lote; diminuiu, volta para o lote.
          </p>
          <Campo label="Motivo">
            <Input value={motivo} onChange={(e) => setMotivo(e.target.value)} />
          </Campo>
          <Campo label="Senha de edição de aplicações">
            <Input type="password" autoComplete="off" value={senha} onChange={(e) => setSenha(e.target.value)} />
          </Campo>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={fechar}>
            Voltar
          </Button>
          <Button
            onClick={() => salvar.mutate()}
            disabled={!mudados.length || !senha || !motivo.trim() || salvar.isPending}
          >
            Salvar correção
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ─── Cancelar / desfazer (com senha) ────────────────────────

function Cancelar({ app, dados, fechar }: { app: Application; dados: DadosPlano; fechar: () => void }) {
  const { data: produtos = [] } = useProdutos();
  const itensApp = new Set(dados.itens.filter((i) => i.application_id === app.id).map((i) => i.id));
  const devolve = new Map<string, number>();
  for (const c of dados.consumos)
    if (itensApp.has(c.application_item_id)) devolve.set(c.product_id, (devolve.get(c.product_id) ?? 0) + c.quantidade);
  const recarregar = useRecarregarPlano();
  const [senha, setSenha] = useState("");
  const [motivo, setMotivo] = useState("");
  const pulada = app.status === "pulada";

  const salvar = useMutation({
    mutationFn: async () =>
      check(
        await supabase.rpc("cancelar_aplicacao", {
          p_application_id: app.id,
          p_senha: senha,
          p_motivo: motivo.trim(),
        }),
      ),
    onSuccess: () => {
      toast.success(pulada ? "Semana pulada desfeita." : "Aplicação cancelada e estoque devolvido.");
      recarregar();
      fechar();
    },
    onError: (e) => toast.error(e.message),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && fechar()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {pulada ? "Desfazer semana pulada" : "Cancelar aplicação"} · {rotuloSemana(app.semana, app.sub_semana)}
          </DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          {pulada
            ? "As doses que este pulo empurrou voltam para a semana de origem."
            : "As quantidades consumidas voltam para os lotes (movimento de estorno) e a semana volta a ficar a realizar."}
        </p>
        {devolve.size > 0 && (
          <div className="rounded-[16px] border p-4 text-sm">
            <p className="mb-1 font-medium">Volta para o estoque</p>
            {[...devolve.entries()].map(([id, q]) => {
              const p = produtos.find((x) => x.id === id);
              return (
                <p key={id} className="flex justify-between gap-3">
                  <span>{p?.nome}</span>
                  <span>{qtd(q, p?.unidade)}</span>
                </p>
              );
            })}
          </div>
        )}
        <Campo label="Motivo">
          <Input value={motivo} onChange={(e) => setMotivo(e.target.value)} />
        </Campo>
        <Campo label="Senha de edição de aplicações">
          <Input type="password" autoComplete="off" value={senha} onChange={(e) => setSenha(e.target.value)} />
        </Campo>
        <DialogFooter>
          <Button variant="outline" onClick={fechar}>
            Voltar
          </Button>
          <Button
            variant="destructive"
            onClick={() => salvar.mutate()}
            disabled={!senha || !motivo.trim() || salvar.isPending}
          >
            Confirmar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
