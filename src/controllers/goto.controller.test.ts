import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { analisarChamada, getReportComRetry, quemAvisar } from "./goto.controller";

// Relatorio no formato do GoTo: cada ramal com a sequencia de status que ele
// teve em callStates. Sem `status`, o ramal so aparece em participants.
interface Ramal {
  ramal: string;
  status?: string[];
  gravou?: boolean;
  ligou?: boolean;
}
interface Opcoes {
  /** Interna: sem numero de fora. No GoTo ela tambem vem como OUTBOUND. */
  interna?: boolean;
  direction?: "INBOUND" | "OUTBOUND";
  /** Status do numero de fora, na mesma linha do tempo. */
  cliente?: string[];
  /** Status do celular para onde a ligacao de entrada foi desviada. */
  celular?: string[];
}
function relatorio(ramais: Ramal[], opcoes: Opcoes = {}): Record<string, unknown> {
  const { interna = false, direction = interna ? "OUTBOUND" : "INBOUND" } = opcoes;
  const { cliente = [], celular = [] } = opcoes;
  const linha = (r: Ramal) => ({
    id: `id-${r.ramal}`,
    originator: r.ligou ? `id-${r.ramal}` : "id-de-quem-ligou",
    type: { value: "LINE", extensionNumber: r.ramal, name: `PESSOA ${r.ramal} - SETOR` },
    ...(r.gravou ? { recordings: [{ id: `rec-${r.ramal}` }] } : {}),
  });
  const numero = (id: string, originator: string) => ({
    id,
    originator,
    type: { value: "PHONE_NUMBER", number: "+557530000000", caller: { number: "+5575999990000" } },
  });
  // Quem liga tem o id igual ao originator: na entrada o cliente, na saida o ramal.
  const ligou = ramais.find((r) => r.ligou);
  const deFora = numero("id-cliente", ligou ? `id-${ligou.ramal}` : "id-cliente");
  const desvio = numero("id-celular", "id-cliente");
  const etapas = Math.max(
    cliente.length,
    celular.length,
    ...ramais.map((r) => r.status?.length ?? 0),
  );
  return {
    direction,
    participants: [
      ...(interna ? [] : [deFora]),
      ...ramais.map(linha),
      ...(celular.length ? [desvio] : []),
    ],
    callStates: Array.from({ length: etapas }, (_, i) => ({
      participants: [
        ...ramais
          .filter((r) => r.status?.[i])
          .map((r) => ({ ...linha(r), status: { value: r.status?.[i] } })),
        ...(cliente[i] ? [{ ...deFora, status: { value: cliente[i] } }] : []),
        ...(celular[i] ? [{ ...desvio, status: { value: celular[i] } }] : []),
      ],
    })),
  };
}
const SO_TOCOU = ["RINGING", "DISCONNECTING"];
const ATENDEU = ["RINGING", "CONNECTED", "DISCONNECTING"];
// Quem liga: o proprio ramal toca, conecta e fica assim enquanto o outro toca.
const LIGOU = ["RINGING", "CONNECTED", "CONNECTED", "DISCONNECTING"];

function avisados(rel: Record<string, unknown>, cortado?: boolean): string[] {
  const analise = analisarChamada(rel);
  return analise ? quemAvisar(analise, cortado).map((l) => l.ramal) : [];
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
  const ligou = { ramal: "258", status: LIGOU, ligou: true };
  const com = (status: string[]) => relatorio([ligou, { ramal: "252", status }], { interna: true });
  assert.deepEqual(avisados(com(ATENDEU)), ["252"]);
  assert.deepEqual(avisados(com(SO_TOCOU)), []);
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

test("saida: o ramal conectado nao basta, quem decide e o cliente", () => {
  const saida = (cliente?: string[]) =>
    relatorio([{ ramal: "258", status: LIGOU, ligou: true, gravou: true }], {
      direction: "OUTBOUND",
      cliente,
    });
  assert.deepEqual(avisados(saida(["", "RINGING", "RINGING", "DISCONNECTING"])), []);
  assert.deepEqual(avisados(saida(["", "RINGING", "CONNECTED", "DISCONNECTING"])), ["258"]);
  // Na duvida avisa: sem status do cliente, ou com status que nao conhecemos.
  assert.deepEqual(avisados(saida()), ["258"]);
  assert.deepEqual(avisados(saida(["", "RINGING", "STATUS_NOVO", "DISCONNECTING"])), ["258"]);
});

test("saida: evento so com {id, status} ainda diz se o cliente atendeu", () => {
  const rel = relatorio([{ ramal: "258", status: LIGOU, ligou: true }], {
    direction: "OUTBOUND",
    cliente: ["", "RINGING", "RINGING", "DISCONNECTING"],
  });
  for (const etapa of rel.callStates as { participants: Record<string, unknown>[] }[]) {
    for (const p of etapa.participants) if (p.id === "id-cliente") delete p.type;
  }
  assert.deepEqual(avisados(rel), []);
});

test("dois ramais conversaram e o celular so tocou: avisa", () => {
  const rel = relatorio(
    [
      { ramal: "258", status: LIGOU, ligou: true },
      { ramal: "252", status: ATENDEU },
    ],
    { direction: "OUTBOUND", cliente: SO_TOCOU },
  );
  assert.deepEqual(avisados(rel), ["258", "252"]);
});

test("entrada desviada para o celular: avisa se atenderam la, e nao se so tocou", () => {
  const com = (celular: string[]) =>
    relatorio([{ ramal: "252", status: SO_TOCOU }], { cliente: ATENDEU, celular });
  assert.deepEqual(avisados(com(ATENDEU)), ["252"]);
  assert.deepEqual(avisados(com(SO_TOCOU)), []);
});

test("relatorio cortado: o atendimento pode ter ficado de fora, entao avisa", () => {
  const fila = relatorio([
    { ramal: "101", status: SO_TOCOU },
    { ramal: "102", status: SO_TOCOU },
  ]);
  assert.deepEqual(avisados(fila, true), ["101", "102"]);
  assert.deepEqual(avisados(fila), []);
  // Se o atendimento ainda aparece, continua so quem atendeu.
  const atendida = relatorio([
    { ramal: "101", status: SO_TOCOU },
    { ramal: "102", status: ATENDEU },
  ]);
  assert.deepEqual(avisados(atendida, true), ["102"]);
});

test("entrada: o status do cliente nao entra na conta", () => {
  const rel = relatorio([{ ramal: "101", status: ATENDEU }], { cliente: SO_TOCOU });
  assert.deepEqual(avisados(rel), ["101"]);
});

// getReportComRetry sem rede e sem relogio: as respostas do GoTo saem da fila (a
// ultima se repete) e as esperas so ficam anotadas.
function goto(t: TestContext, respostas: (number | "rede")[]) {
  Object.assign(process.env, {
    GOTO_CLIENT_ID: "id",
    GOTO_CLIENT_SECRET: "segredo",
    GOTO_REFRESH_TOKEN: "refresh",
  });
  const visto = { pedidos: 0, esperas: [] as number[], erros: [] as string[] };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/oauth/token")) {
      return Response.json({ access_token: "t", expires_in: 3600 });
    }
    const r = respostas[Math.min(visto.pedidos++, respostas.length - 1)];
    if (r === "rede") throw new TypeError("fetch failed");
    return Response.json({ participants: [] }, { status: r });
  });
  t.mock.method(globalThis, "setTimeout", (f: () => void, ms: number) => {
    visto.esperas.push(ms);
    setImmediate(f);
  });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", (m: string) => void visto.erros.push(m));
  return visto;
}

test("aviso: falha passageira do GoTo nao perde o relatorio", async (t) => {
  const visto = goto(t, [404, 500, 429, "rede", 200]);
  assert.ok(await getReportComRetry("conv-1", true));
  assert.deepEqual(visto.esperas, [3_000, 10_000, 10_000, 10_000]);
  assert.deepEqual(visto.erros, []);
});

test("aviso: GoTo fora do ar desiste em ate 90s e deixa registrado", async (t) => {
  const visto = goto(t, [500]);
  assert.equal(await getReportComRetry("conv-2", true), null);
  assert.equal(visto.pedidos, 9);
  assert.match(visto.erros[0], /conv=conv-2 .*HTTP 500.*desistiu depois de 80s/);
});

test("preview e criacao: a falha volta na hora, mas fica registrada", async (t) => {
  const visto = goto(t, [500, 200]);
  assert.equal(await getReportComRetry("conv-3"), null);
  assert.deepEqual([visto.pedidos, visto.esperas], [1, []]);
  assert.match(visto.erros[0], /conv=conv-3 .*HTTP 500/);
});

test("relatorio que nao fica pronto: 30 tentativas a cada 3s, como sempre", async (t) => {
  const visto = goto(t, [404]);
  assert.equal(await getReportComRetry("conv-4"), null);
  assert.equal(visto.pedidos, 30);
  assert.deepEqual(new Set(visto.esperas), new Set([3_000]));
});
