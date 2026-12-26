import { useState, type ReactNode } from "react";

import { Campo } from "@/components/app/campos";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

/**
 * Confirmação dentro do sistema. O confirm() do navegador é bloqueado na pré-visualização do Lovable,
 * por isso toda confirmação passa por aqui. Pode pedir motivo e/ou senha de edição.
 */
export function Confirmar({
  titulo,
  descricao,
  textoBotao = "Confirmar",
  destrutivo = false,
  pedirMotivo = false,
  motivos,
  pedirSenha = false,
  carregando = false,
  onConfirmar,
  fechar,
}: {
  titulo: string;
  descricao?: ReactNode;
  textoBotao?: string;
  destrutivo?: boolean;
  pedirMotivo?: boolean;
  /** Opções em botões (acrescenta "Outro", que abre o texto). */
  motivos?: readonly string[];
  pedirSenha?: boolean;
  carregando?: boolean;
  onConfirmar: (dados: { motivo: string; senha: string }) => void;
  fechar: () => void;
}) {
  const [escolha, setEscolha] = useState<string | null>(null);
  const [texto, setTexto] = useState("");
  const [senha, setSenha] = useState("");
  const livre = !motivos || escolha === "Outro";
  // no texto livre, só pontuação não vale como motivo
  const motivo = livre ? (/[\p{L}\p{N}]/u.test(texto) ? texto : "") : (escolha ?? "");
  const pronto = (!pedirMotivo || motivo.trim()) && (!pedirSenha || senha);

  return (
    <Dialog open onOpenChange={(o) => !o && fechar()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{titulo}</DialogTitle>
        </DialogHeader>
        {descricao && <div className="text-sm text-muted-foreground">{descricao}</div>}
        {(pedirMotivo || pedirSenha) && (
          <div className="grid gap-3">
            {pedirMotivo && (
              <div className="grid gap-2">
                {motivos && (
                  <div className="flex flex-wrap gap-2" role="group" aria-label="Motivo">
                    {[...motivos, "Outro"].map((m) => (
                      <button
                        key={m}
                        type="button"
                        aria-pressed={escolha === m}
                        onClick={() => setEscolha(m)}
                        className={`rounded-full border px-3 py-1.5 text-sm ${
                          escolha === m ? "border-primary bg-primary text-primary-foreground" : "bg-card hover:bg-muted"
                        }`}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                )}
                {livre && (
                  <Campo label={motivos ? "Qual o motivo?" : "Motivo"}>
                    <Input value={texto} onChange={(e) => setTexto(e.target.value)} autoFocus />
                  </Campo>
                )}
              </div>
            )}
            {pedirSenha && (
              <Campo label="Senha de edição">
                <Input type="password" autoComplete="off" value={senha} onChange={(e) => setSenha(e.target.value)} />
              </Campo>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={fechar}>
            Voltar
          </Button>
          <Button
            variant={destrutivo ? "destructive" : "default"}
            disabled={!pronto || carregando}
            onClick={() => onConfirmar({ motivo: motivo.trim(), senha })}
          >
            {textoBotao}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
