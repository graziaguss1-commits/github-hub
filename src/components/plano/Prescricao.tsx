import { useMutation } from "@tanstack/react-query";
import { Lock, Plus, Wand2, X } from "lucide-react";
import { useMemo, useState, type DragEvent, type ReactNode } from "react";
import { toast } from "sonner";

import { Etiqueta, Seletor, Vazio } from "@/components/app/campos";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePode } from "@/lib/auth";
import { dataCurta, inicioDaSemana, num, qtd, rotuloSemana, UNIDADE_LABEL } from "@/lib/format";
import { useProcedimentos } from "@/lib/queries";
import { check, supabase } from "@/lib/supabase";
import type { Plan, PlanDose, PlanPurchase } from "@/lib/types";

import { chaveSemana, corDoItem, useRecarregarPlano, type DadosPlano } from "./dados";

type Troca = Pick<
  PlanDose,
  "substituto_procedure_id" | "substituto_dose" | "substituto_unidade" | "troca_motivo" | "trocado_por" | "trocado_em"
>;

type Chip = {
  key: string;
  purchase_id: string;
  semana: number;
  sub_semana: number;
  dose: string;
  realizada: boolean;
  // dose já gravada: volta com o mesmo id e a mesma observação ao salvar
  id?: string;
  observacao?: string | null;
  // troca feita no Realizar: é preservada ao salvar a prescrição
  troca?: Troca | undefined;
};

let seq = 0;
const novaChave = () => `n${++seq}`;

// Frequência por item, como no NutroClinic.
type Frequencia = "2x" | "semanal" | "quinzenal" | "mensal" | "n";
const FREQUENCIAS: { valor: Frequencia; rotulo: string }[] = [
  { valor: "semanal", rotulo: "Semanal" },
  { valor: "2x", rotulo: "2x por semana" },
  { valor: "quinzenal", rotulo: "Quinzenal" },
  { valor: "mensal", rotulo: "Mensal (a cada 4 semanas)" },
  { valor: "n", rotulo: "A cada N semanas" },
];
// dose = dose de cada aplicação; porSemana = quantas doses na mesma semana (ex.: 7 seringas para levar);
// semanas = em quantas semanas (vazio = até acabar o saldo).
type Config = { frequencia: Frequencia; cadaN: string; inicio: string; dose: string; porSemana: string; semanas: string };

function MiniCampo({ rotulo, children }: { rotulo: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5">
      <span className="text-[11px] text-muted-foreground">{rotulo}</span>
      {children}
    </div>
  );
}

export function Prescricao({ plano, dados }: { plano: Plan; dados: DadosPlano }) {
  const pode = usePode("admin", "medico") && plano.status !== "encerrado";
  const recarregar = useRecarregarPlano();
  const { data: procs = [] } = useProcedimentos();

  const [chips, setChips] = useState<Chip[]>(() =>
    dados.doses.map((d) => ({
      key: d.id,
      id: d.id,
      observacao: d.observacao,
      purchase_id: d.purchase_id,
      semana: d.semana,
      sub_semana: d.sub_semana,
      dose: String(d.dose),
      realizada: d.status === "realizada",
      troca: d.substituto_procedure_id
        ? {
            substituto_procedure_id: d.substituto_procedure_id,
            substituto_dose: d.substituto_dose,
            substituto_unidade: d.substituto_unidade,
            troca_motivo: d.troca_motivo,
            trocado_por: d.trocado_por,
            trocado_em: d.trocado_em,
          }
        : undefined,
    })),
  );
  const [extras, setExtras] = useState<string[]>([]);
  const [config, setConfig] = useState<Record<string, Config>>({});
  const [sujo, setSujo] = useState(false);

  // semanas realizadas ou puladas ficam travadas
  const travadas = useMemo(
    () =>
      new Set(
        dados.aplicacoes
          .filter((a) => a.status === "concluida" || a.status === "pulada")
          .map((a) => chaveSemana(a.semana, a.sub_semana)),
      ),
    [dados.aplicacoes],
  );
  const puladas = useMemo(
    () => new Set(dados.aplicacoes.filter((a) => a.status === "pulada").map((a) => chaveSemana(a.semana, a.sub_semana))),
    [dados.aplicacoes],
  );

  const nomeCompra = (c: PlanPurchase) => procs.find((p) => p.id === c.procedure_id)?.nome ?? "…";
  const compra = (id: string) => dados.compras.find((c) => c.id === id);

  const linhas = useMemo(() => {
    const chaves = new Set<string>([...chips.map((c) => chaveSemana(c.semana, c.sub_semana)), ...travadas, ...extras]);
    if (chaves.size === 0) chaves.add(chaveSemana(1, 1));
    return [...chaves]
      .map((k) => {
        const [s, sub] = k.split("-").map(Number);
        return { semana: s ?? 1, sub: sub ?? 1, chave: k };
      })
      .sort((a, b) => a.semana - b.semana || a.sub - b.sub);
  }, [chips, travadas, extras]);

  const pool = dados.compras.map((c) => {
    const prescrito = chips.filter((x) => x.purchase_id === c.id).reduce((s, x) => s + num(x.dose), 0);
    return { compra: c, prescrito, excede: prescrito > c.contratado + 1e-9 };
  });
  const algumExcede = pool.some((p) => p.excede);

  function mudar(fn: (c: Chip[]) => Chip[]) {
    setChips(fn);
    setSujo(true);
  }

  const primeiraLivre = Math.max(0, ...[...travadas].map((k) => Number(k.split("-")[0]))) + 1;
  const configDe = (id: string): Config => {
    const c = dados.compras.find((x) => x.id === id);
    return (
      config[id] ?? {
        frequencia: "semanal",
        cadaN: "3",
        inicio: String(primeiraLivre),
        dose: String(c?.dose_padrao ?? 1),
        porSemana: "1",
        semanas: "",
      }
    );
  };

  /** Refaz as doses previstas de um item: dose × doses na semana, na frequência escolhida, até o saldo. */
  function dosesDoItem(c: PlanPurchase, base: Chip[]): Chip[] {
    const cfg = configDe(c.id);
    const passo =
      cfg.frequencia === "quinzenal" ? 2 : cfg.frequencia === "mensal" ? 4 : cfg.frequencia === "n" ? Math.max(1, Math.round(num(cfg.cadaN))) : 1;
    const subs = cfg.frequencia === "2x" ? [1, 2] : [1];
    // No 2x por semana, a dose informada é a da semana e cada aplicação leva a metade.
    const doseBase = num(cfg.dose) > 0 ? num(cfg.dose) : c.dose_padrao;
    const doseCfg = cfg.frequencia === "2x" ? Math.round((doseBase / 2) * 100) / 100 : doseBase;
    const porSemana = Math.max(1, Math.round(num(cfg.porSemana)) || 1);
    const limiteSemanas = Math.round(num(cfg.semanas)) || Infinity;
    let semana = Math.max(primeiraLivre, Math.round(num(cfg.inicio)) || primeiraLivre);
    let restante =
      c.contratado - base.filter((x) => x.realizada && x.purchase_id === c.id).reduce((s, x) => s + num(x.dose), 0);
    const novas: Chip[] = [];
    let semanasUsadas = 0;
    let guarda = 0;
    while (restante > 1e-9 && semanasUsadas < limiteSemanas && guarda++ < 500) {
      let usou = false;
      for (const sub of subs) {
        if (travadas.has(chaveSemana(semana, sub))) continue;
        for (let k = 0; k < porSemana && restante > 1e-9; k++) {
          const dose = Math.min(doseCfg, restante);
          novas.push({ key: novaChave(), purchase_id: c.id, semana, sub_semana: sub, dose: String(dose), realizada: false });
          restante -= dose;
          usou = true;
        }
      }
      if (usou) semanasUsadas++;
      semana += passo;
    }
    return novas;
  }

  function distribuirItem(c: PlanPurchase) {
    mudar((cs) => [...cs.filter((x) => x.purchase_id !== c.id || x.realizada), ...dosesDoItem(c, cs)]);
  }

  function distribuirTodos() {
    setExtras([]);
    mudar((cs) => [...cs.filter((x) => x.realizada), ...dados.compras.flatMap((c) => dosesDoItem(c, cs))]);
  }

  function soltar(e: DragEvent, semana: number, sub: number) {
    e.preventDefault();
    const key = e.dataTransfer.getData("text/plain");
    if (travadas.has(chaveSemana(semana, sub))) return;
    mudar((cs) => cs.map((c) => (c.key === key && !c.realizada ? { ...c, semana, sub_semana: sub } : c)));
  }

  function adicionarSemana() {
    const ultima = linhas.at(-1)?.semana ?? 0;
    setExtras((x) => [...x, chaveSemana(ultima + 1, 1)]);
  }

  const salvar = useMutation({
    mutationFn: async () => {
      const doses = chips
        .filter((c) => !c.realizada)
        .map((c) => ({
          id: c.id ?? null,
          observacao: c.observacao ?? null,
          purchase_id: c.purchase_id,
          semana: c.semana,
          sub_semana: c.sub_semana,
          dose: num(c.dose),
          ...(c.troca ?? {}),
        }));
      if (doses.some((d) => d.dose <= 0)) throw new Error("Há dose vazia ou zerada.");
      check(await supabase.rpc("salvar_prescricao", { p_plan_id: plano.id, p_doses: doses }));
    },
    onSuccess: () => {
      toast.success("Prescrição salva.");
      setSujo(false);
      recarregar();
    },
    onError: (e) => toast.error(e.message),
  });

  if (dados.compras.length === 0) {
    return <Vazio>Adicione o que o paciente comprou antes de montar a prescrição.</Vazio>;
  }

  return (
    <div className="grid gap-4">
      <div className="cartao grid gap-3 p-6">
        <p className="font-semibold">Itens do orçamento</p>
        {pool.map(({ compra: c, prescrito, excede }) => {
          const cfg = configDe(c.id);
          const setCfg = (m: Partial<Config>) => setConfig((x) => ({ ...x, [c.id]: { ...cfg, ...m } }));
          const un = c.unidade_dose === "aplicacao" ? "" : UNIDADE_LABEL[c.unidade_dose];
          const falta = c.contratado - prescrito;
          const pct = c.contratado ? Math.min(100, (100 * prescrito) / c.contratado) : 0;
          const estado = excede ? "excede" : prescrito === 0 ? "vazio" : falta <= 1e-9 ? "completo" : "parcial";
          const cor = {
            completo: { borda: "border-[var(--sucesso)]/40 bg-[var(--sucesso)]/5", barra: "bg-[var(--sucesso)]", tom: "ok" as const, texto: "Tudo prescrito" },
            parcial: { borda: "border-[var(--atencao)]/40 bg-[var(--atencao)]/5", barra: "bg-[var(--atencao)]", tom: "alerta" as const, texto: `Faltam ${qtd(falta, c.unidade_dose)}` },
            excede: { borda: "border-[var(--erro)]/40 bg-[var(--erro)]/5", barra: "bg-[var(--erro)]", tom: "perigo" as const, texto: `Excede ${qtd(-falta, c.unidade_dose)}` },
            vazio: { borda: "border-border bg-card", barra: "bg-muted-foreground/40", tom: "neutro" as const, texto: "Não prescrito" },
          }[estado];

          // Prévia do que "Distribuir" vai fazer.
          const doseN = num(cfg.dose) || c.dose_padrao;
          const porSemana = Math.max(1, Math.round(num(cfg.porSemana)) || 1);
          const doisPorSemana = cfg.frequencia === "2x";
          const porSemanaTotal = porSemana;
          const realizado = chips.filter((x) => x.realizada && x.purchase_id === c.id).reduce((t, x) => t + num(x.dose), 0);
          const semanasNecessarias = Math.ceil(Math.max(0, c.contratado - realizado) / (doseN * porSemanaTotal));
          const semanasPrevia = Math.min(semanasNecessarias, Math.round(num(cfg.semanas)) || Infinity);
          const freqTexto = FREQUENCIAS.find((f) => f.valor === cfg.frequencia)?.rotulo.toLowerCase() ?? "";

          return (
            <div key={c.id} className={`rounded-[16px] border px-4 py-3 ${cor.borda}`}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="size-2.5 rounded-full" style={{ background: corDoItem(dados.compras, c.id) }} />
                <p className="font-semibold">{nomeCompra(c)}</p>
                <Etiqueta tom={cor.tom}>{cor.texto}</Etiqueta>
                <span className="ml-auto text-sm text-muted-foreground">
                  {qtd(prescrito)} / {qtd(c.contratado, c.unidade_dose)}
                  {c.vendido_por === "aplicacao" && ` · ${qtd(c.quantidade)} aplicações`}
                </span>
              </div>
              <div className="mt-2 h-1.5 rounded-full bg-muted">
                <div className={`h-1.5 rounded-full ${cor.barra}`} style={{ width: `${pct}%` }} />
              </div>
              {c.observacao && <p className="mt-1 text-xs italic text-muted-foreground">{c.observacao}</p>}

              {pode && (
                <div className="mt-3 flex flex-wrap items-end gap-2">
                  <MiniCampo rotulo={`${cfg.frequencia === "2x" ? "Dose na semana" : "Dose"}${un ? ` (${un})` : ""}`}>
                    <Input className="h-8 w-16" inputMode="decimal" value={cfg.dose} onChange={(e) => setCfg({ dose: e.target.value })} />
                  </MiniCampo>
                  <span className="pb-1.5 text-muted-foreground">×</span>
                  <MiniCampo rotulo="Doses/semana">
                    <Input className="h-8 w-16" inputMode="numeric" value={cfg.porSemana} onChange={(e) => setCfg({ porSemana: e.target.value })} />
                  </MiniCampo>
                  <MiniCampo rotulo="Frequência">
                    <div className="flex gap-1">
                      <Seletor className="h-8 w-40" value={cfg.frequencia} onChange={(e) => setCfg({ frequencia: e.target.value as Frequencia })}>
                        {FREQUENCIAS.map((f) => (
                          <option key={f.valor} value={f.valor}>
                            {f.rotulo}
                          </option>
                        ))}
                      </Seletor>
                      {cfg.frequencia === "n" && (
                        <Input className="h-8 w-12" inputMode="numeric" value={cfg.cadaN} onChange={(e) => setCfg({ cadaN: e.target.value })} aria-label="A cada quantas semanas" />
                      )}

                    </div>
                  </MiniCampo>
                  <MiniCampo rotulo="Início">
                    <div className="flex h-8 items-center rounded-[12px] border border-input bg-card pl-2 shadow-sm">
                      <span className="text-sm text-muted-foreground">S</span>
                      <input className="h-full w-10 bg-transparent px-1 text-sm outline-none" inputMode="numeric" value={cfg.inicio} onChange={(e) => setCfg({ inicio: e.target.value })} />
                    </div>
                  </MiniCampo>
                  <MiniCampo rotulo="Semanas">
                    <Input className="h-8 w-20" inputMode="numeric" placeholder="todas" value={cfg.semanas} onChange={(e) => setCfg({ semanas: e.target.value })} />
                  </MiniCampo>
                  <div className="ml-auto flex gap-1">
                    <Button size="sm" className="h-8" onClick={() => distribuirItem(c)}>
                      <Wand2 /> Distribuir
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 text-destructive"
                      onClick={() => mudar((cs) => cs.filter((x) => x.purchase_id !== c.id || x.realizada))}
                    >
                      Limpar
                    </Button>
                  </div>
                  {doisPorSemana && (
                    <p className="basis-full rounded-[10px] bg-[var(--info)]/10 px-3 py-1.5 text-xs text-[var(--info)]">
                      2x por semana: {qtd(doseN, c.unidade_dose)} na semana, divididos em duas aplicações de{" "}
                      <strong>{qtd(Math.round((doseN / 2) * 100) / 100, c.unidade_dose)}</strong>.
                    </p>
                  )}
                  <p className="basis-full text-xs text-muted-foreground">
                    {doisPorSemana
                      ? `2 aplicações de ${qtd(Math.round((doseN / 2) * 100) / 100, c.unidade_dose)} por semana`
                      : `${porSemana > 1 ? `${porSemana} doses` : "1 dose"} de ${qtd(doseN, c.unidade_dose)} por semana`}{" "}
                    · {freqTexto} · a
                    partir da S{cfg.inicio || primeiraLivre}
                    {semanasPrevia > 0 ? ` → ${semanasPrevia} semana${semanasPrevia > 1 ? "s" : ""}` : " → nada a distribuir (saldo zerado)"}
                  </p>
                </div>
              )}
            </div>
          );
        })}
        {pode && (
          <p className="text-xs text-muted-foreground">
            Ex.: GHK-CU com dose 10 UI, 7 doses na semana, semanal, a partir de S1, por 3 semanas → 7 seringas de 10 UI nas
            semanas 1, 2 e 3. Cada dose fica registrada separada.
          </p>
        )}
      </div>

      {pode && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={distribuirTodos}>
            <Wand2 /> Distribuir todos os itens
          </Button>
          <Button variant="outline" onClick={adicionarSemana}>
            <Plus /> Semana
          </Button>
          <div className="flex-1" />
          {sujo && <span className="text-sm text-[var(--atencao)]">Alterações não salvas</span>}
          <Button onClick={() => salvar.mutate()} disabled={!sujo || algumExcede || salvar.isPending}>
            Salvar prescrição
          </Button>
        </div>
      )}

      <div className="grid gap-2">
        {linhas.map(({ semana, sub, chave }) => {
          const travada = travadas.has(chave);
          const daSemana = chips.filter((c) => c.semana === semana && c.sub_semana === sub);
          const ini = inicioDaSemana(plano.inicio, semana);
          return (
            <div
              key={chave}
              onDragOver={(e) => !travada && e.preventDefault()}
              onDrop={(e) => soltar(e, semana, sub)}
              className={`flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 ${travada ? "bg-muted/60" : "bg-card"}`}
            >
              <div className="w-36 shrink-0">
                <p className="text-sm font-medium">{rotuloSemana(semana, sub)}</p>
                <p className="text-xs text-muted-foreground">
                  {dataCurta(ini)} a {dataCurta(new Date(ini.getTime() + 6 * 86400000))}
                </p>
              </div>
              {travada && (
                <Etiqueta tom={puladas.has(chave) ? "alerta" : "ok"}>
                  <Lock className="mr-1 size-3" />
                  {puladas.has(chave) ? "pulada" : "realizada"}
                </Etiqueta>
              )}
              {daSemana.map((c) => {
                const cp = compra(c.purchase_id);
                return (
                  <div
                    key={c.key}
                    draggable={pode && !c.realizada}
                    onDragStart={(e) => e.dataTransfer.setData("text/plain", c.key)}
                    className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm ${
                      c.realizada ? "border-transparent bg-[var(--sucesso)]/10 text-[var(--sucesso)]" : "cursor-grab"
                    }`}
                    style={
                      c.realizada
                        ? undefined
                        : {
                            borderColor: `${corDoItem(dados.compras, c.purchase_id)}55`,
                            backgroundColor: `${corDoItem(dados.compras, c.purchase_id)}12`,
                          }
                    }
                  >
                    <span
                      className="size-2 shrink-0 rounded-full"
                      style={{ background: c.realizada ? "var(--sucesso)" : corDoItem(dados.compras, c.purchase_id) }}
                    />
                    <span>
                      {c.troca?.substituto_procedure_id
                        ? `${procs.find((p) => p.id === c.troca?.substituto_procedure_id)?.nome ?? "…"} ⇄`
                        : cp
                          ? nomeCompra(cp)
                          : "…"}
                    </span>
                    {pode && !c.realizada ? (
                      <Input
                        className="h-6 w-16 px-1 text-right text-xs"
                        inputMode="decimal"
                        value={c.dose}
                        onChange={(e) =>
                          mudar((cs) => cs.map((x) => (x.key === c.key ? { ...x, dose: e.target.value } : x)))
                        }
                      />
                    ) : (
                      <span className="font-medium">{qtd(c.dose)}</span>
                    )}
                    <span className="text-xs text-muted-foreground">{cp ? UNIDADE_LABEL[cp.unidade_dose] : ""}</span>
                    {pode && !c.realizada && (
                      <button
                        type="button"
                        className="ml-1 text-muted-foreground hover:text-destructive"
                        onClick={() => mudar((cs) => cs.filter((x) => x.key !== c.key))}
                        aria-label="Remover dose"
                      >
                        <X className="size-3.5" />
                      </button>
                    )}
                  </div>
                );
              })}
              {pode && !travada && (
                <AdicionarDose
                  compras={dados.compras}
                  nome={nomeCompra}
                  onAdd={(c) =>
                    mudar((cs) => [
                      ...cs,
                      {
                        key: novaChave(),
                        purchase_id: c.id,
                        semana,
                        sub_semana: sub,
                        dose: String(c.dose_padrao),
                        realizada: false,
                      },
                    ])
                  }
                  onSegunda={
                    sub === 1 && !linhas.some((l) => l.semana === semana && l.sub === 2)
                      ? () => setExtras((x) => [...x, chaveSemana(semana, 2)])
                      : undefined
                  }
                />
              )}
            </div>
          );
        })}
      </div>
      {pode && (
        <p className="text-xs text-muted-foreground">
          Arraste as doses entre semanas. Doses iguais na mesma semana ficam separadas (uma seringa, um registro).
          Semanas realizadas ou puladas ficam travadas.
        </p>
      )}
    </div>
  );
}

function AdicionarDose({
  compras,
  nome,
  onAdd,
  onSegunda,
}: {
  compras: PlanPurchase[];
  nome: (c: PlanPurchase) => string;
  onAdd: (c: PlanPurchase) => void;
  onSegunda: (() => void) | undefined;
}) {
  return (
    <div className="ml-auto flex items-center gap-1">
      <select
        className="h-7 rounded-md border bg-background px-2 text-xs text-muted-foreground"
        value=""
        onChange={(e) => {
          const c = compras.find((x) => x.id === e.target.value);
          if (c) onAdd(c);
        }}
      >
        <option value="">+ dose</option>
        {compras.map((c) => (
          <option key={c.id} value={c.id}>
            {nome(c)}
          </option>
        ))}
      </select>
      {onSegunda && (
        <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" onClick={onSegunda}>
          + 2ª na semana
        </Button>
      )}
    </div>
  );
}
