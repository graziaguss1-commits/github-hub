import { useMutation } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { Campo, Seletor } from "@/components/app/campos";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { dataCurta, inicioDaSemana, num, qtd, rotuloSemana, UNIDADE_LABEL } from "@/lib/format";
import { useProcedimentos } from "@/lib/queries";
import { check, supabase } from "@/lib/supabase";
import type { Plan, PlanDose } from "@/lib/types";

import { chaveSemana, useRecarregarPlano, type DadosPlano } from "./dados";

type Destino = { semana: number; sub: number; rotulo: string };

/** Semanas para onde uma dose pode ir: as que ainda não foram feitas, a 2ª aplicação desta semana e uma semana nova no fim. */
function destinos(plano: Plan, dados: DadosPlano, dose: PlanDose, soParaFrente: boolean): Destino[] {
  const feitas = new Set(
    dados.aplicacoes
      .filter((a) => a.status === "concluida" || a.status === "pulada")
      .map((a) => chaveSemana(a.semana, a.sub_semana)),
  );
  const chaves = new Set(dados.doses.filter((d) => d.status === "prevista").map((d) => chaveSemana(d.semana, d.sub_semana)));
  chaves.add(chaveSemana(dose.semana, 2));
  const ultima = Math.max(0, ...dados.doses.map((d) => d.semana), ...dados.aplicacoes.map((a) => a.semana));
  chaves.add(chaveSemana(ultima + 1, 1));

  const lista: Destino[] = [];
  for (const k of chaves) {
    const [s, sub] = k.split("-").map(Number) as [number, number];
    if (feitas.has(k)) continue;
    if (s === dose.semana && sub === dose.sub_semana) continue;
    if (soParaFrente && (s < dose.semana || (s === dose.semana && sub <= dose.sub_semana))) continue;
    const ini = inicioDaSemana(plano.inicio, s);
    let rotulo = `${rotuloSemana(s, sub)} · ${dataCurta(ini)}`;
    if (s === dose.semana && sub === 2) rotulo = "2ª aplicação desta semana";
    if (s === ultima + 1) rotulo = `${rotuloSemana(s, sub)} (nova) · ${dataCurta(ini)}`;
    lista.push({ semana: s, sub, rotulo });
  }
  return lista.sort((a, b) => a.semana - b.semana || a.sub - b.sub);
}

export function MoverDose({
  plano,
  dados,
  dose,
  nome,
  fechar,
}: {
  plano: Plan;
  dados: DadosPlano;
  dose: PlanDose;
  nome: string;
  fechar: () => void;
}) {
  const recarregar = useRecarregarPlano();
  const compra = dados.compras.find((c) => c.id === dose.purchase_id);
  const emUnidade = (compra?.unidade_dose === "ui" || compra?.unidade_dose === "ml") && !dose.substituto_procedure_id;
  const [modo, setModo] = useState<"inteiro" | "parcial">("inteiro");
  const [quanto, setQuanto] = useState("");
  const [alvo, setAlvo] = useState("");

  const opcoes = useMemo(() => destinos(plano, dados, dose, modo === "parcial"), [plano, dados, dose, modo]);
  const un = compra ? UNIDADE_LABEL[compra.unidade_dose] : "";
  const fica = dose.dose - num(quanto);

  const mover = useMutation({
    mutationFn: async () => {
      const d = opcoes.find((o) => chaveSemana(o.semana, o.sub) === alvo);
      if (!d) throw new Error("Escolha para qual semana.");
      check(
        await supabase.rpc("mover_dose", {
          p_dose_id: dose.id,
          p_semana: d.semana,
          p_sub_semana: d.sub,
          p_quantidade: modo === "parcial" ? num(quanto) : null,
        }),
      );
      return d;
    },
    onSuccess: (d) => {
      toast.success(`${modo === "parcial" ? `${qtd(num(quanto), compra?.unidade_dose)} de ` : ""}${nome} foi para ${d.rotulo}.`);
      recarregar();
      fechar();
    },
    onError: (e) => toast.error(e.message),
  });

  const parcialValido = num(quanto) > 0 && fica > 0;

  return (
    <Dialog open onOpenChange={(o) => !o && fechar()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Mover para outra semana</DialogTitle>
        </DialogHeader>
        <p className="text-sm">
          <strong>{nome}</strong> — {qtd(dose.dose, compra?.unidade_dose)} · {rotuloSemana(dose.semana, dose.sub_semana)}
        </p>
        {emUnidade && (
          <div className="inline-flex w-fit rounded-full border p-0.5">
            {(["inteiro", "parcial"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => {
                  setModo(m);
                  setAlvo("");
                }}
                className={`rounded-full px-4 py-1 text-sm ${modo === m ? "bg-primary text-primary-foreground" : ""}`}
              >
                {m === "inteiro" ? "Inteiro" : "Parcial"}
              </button>
            ))}
          </div>
        )}
        <div className="grid gap-3">
          {modo === "parcial" && (
            <Campo label={`Quanto vai para outra semana (${un})`}>
              <Input inputMode="decimal" value={quanto} onChange={(e) => setQuanto(e.target.value)} autoFocus />
            </Campo>
          )}
          {modo === "parcial" && num(quanto) > 0 && (
            <p className={`text-sm ${parcialValido ? "text-muted-foreground" : "text-destructive"}`}>
              {parcialValido
                ? `Fica nesta semana: ${qtd(fica, compra?.unidade_dose)} de ${qtd(dose.dose, compra?.unidade_dose)}.`
                : 'Para mover tudo, use "Inteiro".'}
            </p>
          )}
          <Campo label="Para">
            <Seletor value={alvo} onChange={(e) => setAlvo(e.target.value)}>
              <option value="">Escolha a semana…</option>
              {opcoes.map((o) => (
                <option key={chaveSemana(o.semana, o.sub)} value={chaveSemana(o.semana, o.sub)}>
                  {o.rotulo}
                </option>
              ))}
            </Seletor>
          </Campo>
          <p className="text-xs text-muted-foreground">
            {modo === "inteiro"
              ? "A dose sai desta semana e vai inteira para a semana escolhida. As outras semanas não mudam."
              : "A parte movida vai para a semana escolhida (soma na dose do mesmo item, se já houver). O total comprado não muda."}
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={fechar}>
            Voltar
          </Button>
          <Button
            onClick={() => mover.mutate()}
            disabled={!alvo || mover.isPending || (modo === "parcial" && !parcialValido)}
          >
            Mover
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TrocarDose({
  dados,
  dose,
  nome,
  fechar,
}: {
  dados: DadosPlano;
  dose: PlanDose;
  nome: string;
  fechar: () => void;
}) {
  const recarregar = useRecarregarPlano();
  const { data: procs = [] } = useProcedimentos();
  const [novo, setNovo] = useState(dose.substituto_procedure_id ?? "");
  const [motivo, setMotivo] = useState("");
  const [proximas, setProximas] = useState(false);
  const compra = dados.compras.find((c) => c.id === dose.purchase_id);
  const temProximas = dados.doses.some(
    (d) =>
      d.status === "prevista" &&
      d.purchase_id === dose.purchase_id &&
      (d.semana > dose.semana || (d.semana === dose.semana && d.sub_semana > dose.sub_semana)),
  );

  const trocar = useMutation({
    mutationFn: async () =>
      check(
        await supabase.rpc("trocar_dose", {
          p_dose_id: dose.id,
          p_novo_procedure_id: novo,
          p_motivo: motivo.trim(),
          p_proximas: proximas,
        }),
      ) as number,
    onSuccess: (n) => {
      toast.success(novo === compra?.procedure_id ? "Troca desfeita." : `Medicação trocada em ${n} dose(s).`);
      recarregar();
      fechar();
    },
    onError: (e) => toast.error(e.message),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && fechar()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Trocar medicação</DialogTitle>
        </DialogHeader>
        <p className="text-sm">
          <strong>{nome}</strong> · {rotuloSemana(dose.semana, dose.sub_semana)}
        </p>
        <div className="grid gap-3">
          <Campo label="Trocar por">
            <Seletor value={novo} onChange={(e) => setNovo(e.target.value)}>
              <option value="">Escolha a medicação…</option>
              {procs
                .filter((p) => p.ativo && p.categoria !== "acompanhamento")
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.nome}
                    {p.id === compra?.procedure_id ? " (original — desfaz a troca)" : ""}
                  </option>
                ))}
            </Seletor>
          </Campo>
          <Campo label="Motivo">
            <Input value={motivo} onChange={(e) => setMotivo(e.target.value)} />
          </Campo>
          {temProximas && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={proximas} onChange={(e) => setProximas(e.target.checked)} />
              Trocar também nas próximas semanas deste item
            </label>
          )}
          <p className="text-xs text-muted-foreground">
            Sem cobrança (cortesia). A baixa de estoque sai da medicação nova, na dose do cadastro dela. O saldo comprado continua
            contando o item original.
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={fechar}>
            Voltar
          </Button>
          <Button onClick={() => trocar.mutate()} disabled={!novo || !motivo.trim() || trocar.isPending}>
            Trocar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
