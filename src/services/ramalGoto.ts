import { isRecord } from "../lib/errors";

// Conferencia do ramal que a pessoa digita no Perfil do app contra os ramais
// que existem no GoTo. Motivo (16/11/2026): o ramal e texto em todo o caminho,
// e "60" nao e "060". O backend publica o aviso de ligacao no canal com o
// numero exato do GoTo (ramal:060) e o app assinava o que foi digitado
// (ramal:60): 4 dias sem pop-up e sem ligacao na aba, e nenhum erro aparecia.
//
// Aqui so a parte pura (formato da resposta e comparacao), para dar teste sem
// GoTo. A busca e o cache ficam em gotoApi.ts.

export interface PaginaRamais {
  numeros: string[];
  proximo: string;
}

// Uma pagina do GET /voice-admin/v1/extensions. O formato nao foi conferido
// contra a conta real (a referencia da API nao abre sem login); seguimos o das
// outras listas do Voice Admin (`items` + `nextPageMarker`) e aceitamos o
// numero como `number` ou `extensionNumber`, em texto ou numero. O que nao
// bater vira lista vazia, e lista vazia nunca reprova ninguem (ver abaixo).
export function ramaisDaPagina(payload: unknown): PaginaRamais {
  if (!isRecord(payload)) return { numeros: [], proximo: "" };
  const itens = Array.isArray(payload.items) ? payload.items : [];
  const numeros: string[] = [];
  for (const item of itens) {
    if (!isRecord(item)) continue;
    const bruto = item.number ?? item.extensionNumber;
    const numero =
      typeof bruto === "string" || typeof bruto === "number" ? String(bruto).trim() : "";
    if (/^\d+$/.test(numero)) numeros.push(numero);
  }
  const proximo =
    typeof payload.nextPageMarker === "string" ? payload.nextPageMarker : "";
  return { numeros, proximo };
}

export type RamalConferido =
  | { conferido: true; existe: true }
  | { conferido: true; existe: false; sugestao?: string }
  | { conferido: false; motivo: string };

const semZerosAEsquerda = (n: string) => n.replace(/^0+(?=\d)/, "");

// Lista vazia = nao deu para conferir (formato diferente do esperado, conta
// sem permissao...). Nesse caso o app salva como antes: reprovar todo mundo
// por falta de lista travaria o Perfil de todos.
// A sugestao so cobre o erro que ja aconteceu, o zero a esquerda ("60" ->
// "060"): sugerir pelo "mais parecido" chutaria o ramal de outra pessoa.
export function conferirNaLista(ramal: string, ramais: readonly string[]): RamalConferido {
  if (ramais.length === 0) {
    return { conferido: false, motivo: "O GoTo nao devolveu nenhum ramal." };
  }
  const alvo = ramal.trim();
  if (ramais.includes(alvo)) return { conferido: true, existe: true };
  const sugestao = ramais.find(
    (n) => n !== alvo && semZerosAEsquerda(n) === semZerosAEsquerda(alvo),
  );
  return sugestao
    ? { conferido: true, existe: false, sugestao }
    : { conferido: true, existe: false };
}
