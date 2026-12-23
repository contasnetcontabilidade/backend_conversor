import { test } from "node:test";
import assert from "node:assert/strict";
import { analisarChamada, quemAvisar } from "./goto.controller";

// Relatorio no formato do GoTo: cada ramal com a sequencia de status que ele
// teve em callStates. Sem `status`, o ramal so aparece em participants.
interface Ramal {
  ramal: string;
  status?: string[];
  gravou?: boolean;
  ligou?: boolean;
}
function relatorio(ramais: Ramal[], externo = true): Record<string, unknown> {
  const linha = (r: Ramal) => ({
    id: `id-${r.ramal}`,
    originator: r.ligou ? `id-${r.ramal}` : "id-de-quem-ligou",
    type: { value: "LINE", extensionNumber: r.ramal, name: `PESSOA ${r.ramal} - SETOR` },
    ...(r.gravou ? { recordings: [{ id: `rec-${r.ramal}` }] } : {}),
  });
  const cliente = {
    id: "id-cliente",
    originator: "id-cliente",
    type: { value: "PHONE_NUMBER", number: "+557530000000", caller: { number: "+5575999990000" } },
  };
  const etapas = Math.max(0, ...ramais.map((r) => r.status?.length ?? 0));
  return {
    direction: externo ? "INBOUND" : "INTERNAL",
    participants: [...(externo ? [cliente] : []), ...ramais.map(linha)],
    callStates: Array.from({ length: etapas }, (_, i) => ({
      participants: ramais
        .filter((r) => r.status?.[i])
        .map((r) => ({ ...linha(r), status: { value: r.status?.[i] } })),
    })),
  };
}
const SO_TOCOU = ["RINGING", "DISCONNECTING"];
const ATENDEU = ["RINGING", "CONNECTED", "DISCONNECTING"];

function avisados(rel: Record<string, unknown>): string[] {
  return quemAvisar(analisarChamada(rel)?.answerers ?? []).map((l) => l.ramal);
}

test("fila em que ninguem atendeu: ninguem e avisado", () => {
  const rel = relatorio([
    { ramal: "101", status: SO_TOCOU },
    { ramal: "102", status: SO_TOCOU },
    { ramal: "103", status: SO_TOCOU },
  ]);
  assert.deepEqual(avisados(rel), []);
  // A trava do chamado continua: ele prefere um atendente a mais a nenhum.
  assert.equal(analisarChamada(rel)?.answerers.length, 3);
});

test("fila com um atendimento: so quem atendeu e avisado", () => {
  const rel = relatorio([
    { ramal: "101", status: SO_TOCOU },
    { ramal: "102", status: ATENDEU, gravou: true },
    { ramal: "103", status: SO_TOCOU },
  ]);
  assert.deepEqual(avisados(rel), ["102"]);
});

test("interna: avisa quando o outro ramal atendeu, e nao quando so tocou", () => {
  const ligou = { ramal: "258", status: ["CONNECTED", "CONNECTED", "DISCONNECTING"], ligou: true };
  assert.deepEqual(avisados(relatorio([ligou, { ramal: "252", status: ATENDEU }], false)), ["252"]);
  assert.deepEqual(avisados(relatorio([ligou, { ramal: "252", status: SO_TOCOU }], false)), []);
});

test("mesmo ramal em dois aparelhos: atender em um basta", () => {
  const rel = relatorio([
    { ramal: "252", status: SO_TOCOU },
    { ramal: "252", status: ATENDEU },
  ]);
  // Ids diferentes, como no relatorio real (um por aparelho).
  (rel.participants as { id: string }[])[2].id = "id-252-softphone";
  for (const etapa of rel.callStates as { participants: { id: string }[] }[]) {
    if (etapa.participants[1]) etapa.participants[1].id = "id-252-softphone";
  }
  assert.deepEqual(avisados(rel), ["252"]);
});

test("na duvida avisa: sem status no relatorio, ou so tocou mas tem gravacao", () => {
  assert.deepEqual(avisados(relatorio([{ ramal: "101" }])), ["101"]);
  assert.deepEqual(
    avisados(
      relatorio([
        { ramal: "101", status: SO_TOCOU },
        { ramal: "102", status: SO_TOCOU, gravou: true },
      ]),
    ),
    ["102"],
  );
});
