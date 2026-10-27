import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { fromPortalLines as appFromPortalLines, vatShares as appVatShares } from "../extension/lib/logic.js";

const snippet = createRequire(import.meta.url)("../scripts/capture-labelled.js");

const portalLines = (specs: [number, number, string?][]) =>
  specs.map(([taxaIva, valorBaseTributavel, tipoTaxaIva = "IVA"]) => ({ taxaIva, valorBaseTributavel, tipoTaxaIva, valorIva: 0, valorTotal: valorBaseTributavel, motivoIsencao: null }));

describe("capture-labelled.js shares match extension/lib/logic.js", () => {
  const cases = [
    portalLines([[2300, 1040], [600, 330]]),
    portalLines([[600, 1], [1300, 1], [2300, 1]]),
    portalLines([[0, 5000, "ISE"]]),
    portalLines([[0, 3000, "ISE"], [2300, 1000]]),
    portalLines([[2300, -400], [2300, 900]]),
    portalLines([[600, 333], [1300, 333], [2300, 334], [0, 7, "ISE"]]),
  ];
  test.each(cases.map((c, i) => [i, c]))("case %d", (_i, linhas: any) => {
    expect(snippet.vatShares(snippet.fromPortalLines(linhas))).toEqual(appVatShares(appFromPortalLines(linhas)));
  });
  test("empty lines give null", () => {
    expect(snippet.vatShares([])).toBeNull();
  });
});
