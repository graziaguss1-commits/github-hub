import { brl, qtd } from "@/lib/format";
import type { QuoteItem } from "@/lib/types";

import { useDadosPlano } from "./dados";

/** Usado x restante de cada item, para conferir antes de cancelar ou encerrar. */
export function SaldoRestante({ planId, orcamento }: { planId: string; orcamento?: { itens: QuoteItem[]; subtotal: number; total: number } }) {
  const { data: dados } = useDadosPlano(planId);
  if (!dados) return <p className="text-sm text-muted-foreground">Calculando o saldo…</p>;

  const linhas = dados.saldo.map((s) => ({ ...s, resta: Math.max(0, s.contratado - s.aplicado) }));
  if (linhas.length === 0) return null;

  // Valor proporcional ao que não foi usado, já com desconto e acréscimo. Item trocado ou de cortesia vale zero.
  let valor = 0;
  if (orcamento && orcamento.subtotal > 0) {
    const porProcedimento = new Map<string, { subtotal: number; contratado: number }>();
    for (const i of orcamento.itens) {
      if (i.cortesia) continue;
      const g = porProcedimento.get(i.procedure_id) ?? { subtotal: 0, contratado: 0 };
      g.subtotal += i.subtotal;
      g.contratado += i.vendido_por === "aplicacao" ? i.quantidade * i.dose_padrao : i.quantidade;
      porProcedimento.set(i.procedure_id, g);
    }
    for (const [proc, g] of porProcedimento) {
      const resta = linhas.filter((l) => l.procedure_id === proc).reduce((t, l) => t + l.resta, 0);
      if (g.contratado > 0) valor += g.subtotal * Math.min(1, resta / g.contratado);
    }
    valor *= orcamento.total / orcamento.subtotal;
  }

  return (
    <div className="rounded-[16px] border p-4 text-sm text-foreground">
      <p className="mb-2 font-medium">Saldo não utilizado</p>
      <ul className="grid gap-1">
        {linhas.map((l) => (
          <li key={l.purchase_id} className="flex justify-between gap-3">
            <span>{l.procedimento}</span>
            <span className="text-right text-muted-foreground">
              usado {qtd(l.aplicado)} de {qtd(l.contratado, l.unidade_dose)} ·{" "}
              <strong className="text-foreground">restam {qtd(l.resta, l.unidade_dose)}</strong>
            </span>
          </li>
        ))}
      </ul>
      {orcamento && (
        <p className="mt-3 border-t pt-2">
          Valor proporcional ao que não foi usado: <strong>{brl(valor)}</strong>
          <span className="block text-xs text-muted-foreground">
            Só para referência: o sistema não registra o que foi pago, então não calcula devolução.
          </span>
        </p>
      )}
    </div>
  );
}
