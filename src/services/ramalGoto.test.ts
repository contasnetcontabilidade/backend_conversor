import { test } from "node:test";
import assert from "node:assert/strict";
import { conferirNaLista, ramaisDaPagina } from "./ramalGoto";

test("pagina do Voice Admin: numero em texto ou numero, e o marcador da proxima", () => {
  const pagina = ramaisDaPagina({
    items: [
      { id: "a", number: "060", name: "Fulana" },
      { id: "b", extensionNumber: 258 },
      { id: "c", number: "+5575999990000" }, // nao e ramal
      { id: "d" },
      "lixo",
    ],
    nextPageMarker: "abc",
  });
  assert.deepEqual(pagina, { numeros: ["060", "258"], proximo: "abc" });
});

test("resposta fora do formato vira lista vazia, sem quebrar", () => {
  assert.deepEqual(ramaisDaPagina(null), { numeros: [], proximo: "" });
  assert.deepEqual(ramaisDaPagina({ raw: "<html>" }), { numeros: [], proximo: "" });
});

test("ramal que existe passa", () => {
  assert.deepEqual(conferirNaLista("258", ["060", "258"]), { conferido: true, existe: true });
  assert.deepEqual(conferirNaLista(" 060 ", ["060"]), { conferido: true, existe: true });
});

test("o caso de 16/11: 60 digitado, 060 no GoTo", () => {
  assert.deepEqual(conferirNaLista("60", ["060", "258"]), {
    conferido: true,
    existe: false,
    sugestao: "060",
  });
  // E o contrario tambem.
  assert.deepEqual(conferirNaLista("0258", ["258"]), {
    conferido: true,
    existe: false,
    sugestao: "258",
  });
});

test("ramal que nao existe, sem parecido por zero, nao ganha sugestao", () => {
  assert.deepEqual(conferirNaLista("259", ["060", "258"]), {
    conferido: true,
    existe: false,
  });
});

test("lista vazia nao reprova ninguem", () => {
  const r = conferirNaLista("60", []);
  assert.equal(r.conferido, false);
});
