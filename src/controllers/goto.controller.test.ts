import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as Ably from "ably";
import {
  analisarChamada,
  getReportComRetry,
  gotoWebhookController,
  quemAvisar,
} from "./goto.controller";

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
  // `number` e sempre o numero do escritorio. O de fora vem em `caller` se foi ele
  // que ligou, ou em `callee` se fomos nos que ligamos (doc do GoTo).
  const numero = (id: string, originator: string, deFora: string) => ({
    id,
    originator,
    type: {
      value: "PHONE_NUMBER",
      number: "+557530000000",
      [id === originator ? "caller" : "callee"]: { number: deFora },
    },
  });
  // Quem liga tem o id igual ao originator: na entrada o cliente, na saida o ramal.
  const ligou = ramais.find((r) => r.ligou);
  const deFora = numero("id-cliente", ligou ? `id-${ligou.ramal}` : "id-cliente", "+5575999990000");
  const desvio = numero("id-celular", "id-cliente", "+5575988880000");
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

// A lista do relatorio pode vir sem alguem que participou, e que so esta nos eventos.
function foraDaLista(id: string, rel: Record<string, unknown>): Record<string, unknown> {
  const lista = rel.participants as { id: string }[];
  return { ...rel, participants: lista.filter((p) => p.id !== id) };
}

test("cliente fora da lista: a ligacao continua sendo com cliente", () => {
  const saida = (cliente: string[]) =>
    foraDaLista(
      "id-cliente",
      relatorio([{ ramal: "258", status: LIGOU, ligou: true }], { direction: "OUTBOUND", cliente }),
    );
  assert.deepEqual(avisados(saida(["", "RINGING", "CONNECTED", "DISCONNECTING"])), ["258"]);
  assert.deepEqual(avisados(saida(["", "RINGING", "RINGING", "DISCONNECTING"])), []);

  const entrada = foraDaLista(
    "id-cliente",
    relatorio([{ ramal: "101", status: ATENDEU }], { cliente: ATENDEU }),
  );
  assert.deepEqual(avisados(entrada), ["101"]);
  assert.equal(analisarChamada(entrada)?.tipo, "externo");
  assert.equal(analisarChamada(entrada)?.numeroExterno, "+5575999990000");

  // Desviada: o celular esta na lista, mas quem ligou continua sendo o cliente.
  const desviada = foraDaLista(
    "id-cliente",
    relatorio([{ ramal: "252", status: SO_TOCOU }], { cliente: ATENDEU, celular: ATENDEU }),
  );
  assert.deepEqual(avisados(desviada), ["252"]);
  assert.equal(analisarChamada(desviada)?.numeroExterno, "+5575999990000");
});

test("telefone do cliente: quem ligou ou para quem ligamos, nunca o do escritorio", () => {
  const cliente = ["", "RINGING", "CONNECTED", "DISCONNECTING"];
  const saida = relatorio([{ ramal: "258", status: LIGOU, ligou: true }], {
    direction: "OUTBOUND",
    cliente,
  });
  assert.equal(analisarChamada(saida)?.numeroExterno, "+5575999990000");
  const entrada = relatorio([{ ramal: "101", status: ATENDEU }], { cliente: ATENDEU });
  assert.equal(analisarChamada(entrada)?.numeroExterno, "+5575999990000");
  // Se o GoTo nao disser para onde ligamos, fica sem numero.
  const [doCliente] = saida.participants as { type: Record<string, unknown> }[];
  delete doCliente.type.callee;
  assert.equal(analisarChamada(saida)?.tipo, "externo");
  assert.equal(analisarChamada(saida)?.numeroExterno, "");
});

test("numero sem DID (PHONE_NUMBER_UNKNOWN) tambem e cliente", () => {
  const saida = (cliente: string[]) => {
    const rel = relatorio([{ ramal: "258", status: LIGOU, ligou: true }], {
      direction: "OUTBOUND",
      cliente,
    });
    // O mesmo objeto da lista aparece copiado nos eventos: troca o tipo em todos.
    const eventos = rel.callStates as { participants: Record<string, unknown>[] }[];
    for (const p of [rel, ...eventos].flatMap((e) => e.participants as Record<string, unknown>[])) {
      if (p.id === "id-cliente") {
        p.type = { value: "PHONE_NUMBER_UNKNOWN", callee: { number: "+5575999990000" } };
      }
    }
    return rel;
  };
  const atendida = saida(["", "RINGING", "CONNECTED", "DISCONNECTING"]);
  assert.deepEqual(avisados(atendida), ["258"]);
  assert.equal(analisarChamada(atendida)?.numeroExterno, "+5575999990000");
  assert.deepEqual(avisados(saida(["", "RINGING", "RINGING", "DISCONNECTING"])), []);
});

test("interna: o celular que so tocou junto, visto so nos eventos, nao a torna externa", () => {
  const rel = foraDaLista(
    "id-cliente",
    relatorio(
      [
        { ramal: "258", status: LIGOU, ligou: true },
        { ramal: "252", status: ATENDEU },
      ],
      { direction: "OUTBOUND", cliente: SO_TOCOU },
    ),
  );
  const analise = analisarChamada(rel);
  assert.equal(analise?.tipo, "interno");
  assert.equal(analise?.caller?.ramal, "258");
  assert.deepEqual(avisados(rel), ["252"]);
});

test("interna com quem ligou fora da lista: ele nao conta como atendente", () => {
  const com = (status: string[]) =>
    foraDaLista(
      "id-258",
      relatorio([{ ramal: "258", status: LIGOU, ligou: true }, { ramal: "252", status }], {
        interna: true,
      }),
    );
  assert.deepEqual(avisados(com(SO_TOCOU)), []);
  assert.deepEqual(avisados(com(ATENDEU)), ["252"]);
  assert.equal(analisarChamada(com(ATENDEU))?.caller?.ramal, "258");
});

// getReportComRetry sem rede e sem relogio: as respostas do GoTo saem da fila (a
// ultima se repete) e as esperas so ficam anotadas.
function goto(
  t: TestContext,
  respostas: (number | "rede")[],
  relatorioDoGoto: unknown = { participants: [] },
) {
  Object.assign(process.env, {
    GOTO_CLIENT_ID: "id",
    GOTO_CLIENT_SECRET: "segredo",
    GOTO_REFRESH_TOKEN: "refresh",
  });
  const visto = { pedidos: 0, esperas: [] as number[], erros: [] as string[] };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.startsWith("https://redis.teste")) throw new TypeError("fetch failed");
    if (url.includes("/oauth/token")) {
      return Response.json({ access_token: "t", expires_in: 3600 });
    }
    const r = respostas[Math.min(visto.pedidos++, respostas.length - 1)];
    if (r === "rede") throw new TypeError("fetch failed");
    return Response.json(relatorioDoGoto, { status: r });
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

test("interna com o Redis fora do ar: quem atendeu e avisado mesmo assim", async (t) => {
  const visto = goto(
    t,
    [200],
    relatorio([{ ramal: "258", status: LIGOU, ligou: true }, { ramal: "252", status: ATENDEU }], {
      interna: true,
    }),
  );
  const env = {
    GOTO_WEBHOOK_TOKEN: "token",
    ABLY_API_KEY: "falsa.x:y",
    KV_REST_API_URL: "https://redis.teste",
    KV_REST_API_TOKEN: "teste",
  };
  Object.assign(process.env, env);
  t.after(() => Object.keys(env).forEach((k) => delete process.env[k]));
  t.mock.method(console, "log", () => {});
  const avisos: string[] = [];
  const canal = Object.getPrototypeOf(new Ably.Rest("falsa.x:y").channels.get("x"));
  t.mock.method(canal, "publish", async function (this: { name: string }) {
    avisos.push(this.name);
  });

  const state = { type: "ENDING", participants: [] };
  const content = { metadata: { conversationSpaceId: "conv-5", direction: "OUTBOUND" }, state };
  await gotoWebhookController(
    { params: { token: "token" }, body: { content } } as never,
    { sendStatus() {} } as never,
  );
  // O roteamento segue depois da resposta: espera ele acabar, com limite.
  for (let i = 0; i < 500 && avisos.length < 2; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(avisos, ["ramal:258", "ramal:252"]);
  assert.ok(visto.erros.some((e) => /conv=conv-5 .*Redis/.test(e)));
});
