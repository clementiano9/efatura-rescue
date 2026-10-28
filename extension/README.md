# e-Fatura Rescue: Chrome extension

Runs on e-Fatura's "resolver pendências" page. It reads each pending invoice, fetches its VAT lines, asks Jev for the IRS category, and presses the category button when Jev's confidence is above 0.8. It never presses Submeter.

## Load it
- **Store build:** `manifest.json` only. It runs on the real portal and talks to the proxy at `PROXY_URL` (top of `background.js`). Users need no keys.
- **Dev build (mock page + local proxy):** `manifest.dev.json` adds the `http://localhost:3210` mock page and `http://localhost:8790` as a host. It is a full manifest, not a patch, so it never reaches the store build. To load it, copy the folder, swap the manifest and point `PROXY_URL` at your local proxy:
  ```sh
  D=/tmp/efr-dev; rm -rf $D; cp -R extension $D
  cp $D/manifest.dev.json $D/manifest.json
  sed -i '' 's|https://efatura-rescue-proxy.fly.dev|http://localhost:8790|' $D/background.js
  ```
  Then **Load unpacked** on `$D` in `chrome://extensions`. Start the mock page with `cd demo && bun server.ts` and open http://localhost:3210/fixture/resolverListaPendenciasAdquirenteForm.action.
- **Packaging for the store:** zip `extension/` without `manifest.dev.json`, `README.md`, `sync-keys.ts`, `config.local.json` and `lib/fixture-nifs.json` (the last three are dev leftovers nothing reads any more).
- **Own keys (advanced):** Settings → Advanced → "Use my own keys". The browser then asks for openrouter.ai, api.typesafe.ai and www.nif.pt (`optional_host_permissions`); turning it off removes them. Without it, the extension never contacts those sites.

## Use
- Open [resolver pendências](https://faturas.portaldasfinancas.gov.pt/resolverListaPendenciasAdquirenteForm.action) with page translation **off**, then press **Sort pending invoices** in the panel at the bottom right.
- Green rows are filled in. Amber rows show the best guess and runner-up with a **Use …** button. Check those, then press the portal's own **Submeter**.
- If the page no longer looks as expected, or the proxy's flag says `autofill: false`, the panel shows "O portal mudou; está a caminho uma atualização." (English: "The portal changed; an update is on its way.") and nothing is filled in.

## How it works
| Step | Where | What |
|---|---|---|
| Read | `content.js` | Each row `tr#documento_<id>`: NIF, name, number, date, VAT, total. It switches the list to 50 rows, and rows on later list pages are sorted when you open those pages. |
| VAT lines | `content.js` | Fetches `detalheDocumentoAdquirente.action` with your session and reads the `dadosLinhasDocumento` array |
| Page check | `content.js`, `lib/pagecheck.js` | On load: `#listaPendencias`, rows `tr#documento_<id>` with 6+ cells, all 16 category buttons with the expected `data-original-title`, and the length selector. Any miss turns the panel off. |
| Merchant activity | proxy | The proxy looks up the merchant's CAE. While it is unknown the proxy answers `caeKnown: false`; `background.js` re-asks after `retryAfter` (`chrome.alarms`) and tells only the tabs that asked. |
| Decide | `background.js` + `lib/proxy.js` | `POST /v1/decide` with only `buildPayload`'s output, the `X-Install-Id` header and, when stored, the `X-Install-Pass` header. The 0.8 gate and the amount guard run here. Any failure leaves the row amber and unclicked. |
| Install pass | `background.js`, `lib/pow.js`, `lib/proxy.js` | Once per install, in the background: `GET /v1/challenge`, a SHA-256 proof of work (time-boxed), `POST /v1/register`, then `{ pass, since }` in `chrome.storage.local`. A decide never waits for it; without a pass the proxy answers cached and known merchants only, and other rows turn amber (`limited`). On `bad_pass` the pass is dropped and renewed once. |
| Flags | `lib/proxy.js` | `GET /v1/flags` on page load (cached 5 min) and the `flags` in every reply: booleans and one message, never selectors or code. |
| Counts | `background.js`, `lib/events.js` | Anonymous daily totals to `POST /v1/events` without the install ID. Opt-out in Settings. |
| Re-ask | `content.js` | After the first pass, each amber row is asked again with the merchant's settled invoices on the page (category and totals) as evidence. Confident rows are never re-asked. |
| Apply | `content.js` | Clicks `button[value=code]` only if the code is one of the 16 categories and the button's `data-original-title` matches the expected label. A button you pick yourself always wins. |
| Same-sector pop-up | `content.js` | When one merchant has several invoices on the page, the portal asks whether to give them all the same sector (`#modalPendencias`). The extension clicks one button at a time and answers **Só esta** (`#oneBtn`), because Jev decides each invoice separately. It never presses `#allBtn`, and a pop-up you trigger yourself is left for you. |

## Tested (2026-09-25, Chrome for Testing, on the mock page)
- Sort filled in 9 of 11 sample invoices, all correct. The gym protein bar (Jev 48% Ginásios vs 47% Outros) and the take-away bread (79%) stayed amber.
- The Jev answers were real ones recorded by `demo/eval.ts --hint`, loaded into storage, because no Jev key was set during the test.
- A relabelled button was not clicked. A category the user picked before sorting was kept. **Use …** applied the best guess.
- Paging with DataTables 1.9: Sort switched 10 rows to 50. With a 5-row list, opening pages 2 and 3 sorted those rows too.
- The service worker was killed and restarted, and the next run worked (cache is in `chrome.storage`).
- Same-sector pop-up (mock uses the real IDs): every pop-up was answered with Só esta and none was left open. The two amber rows of repeat merchants stayed unselected, so All was never pressed.

## Real portal (2026-09-25, first run)
- 49 of 50 pending invoices were filled in, and 1 was left for the user. 7 merchants were queued for nif.pt.
- The same-sector pop-up appeared during the run; handling it was added after this run.

## Not yet tested on the real portal
- Whether Submeter saves picks made on list pages you're not currently viewing
- The detail-page fetch with a real session, and the nif.pt response for real merchants
- The error rows the portal shows for a rejected category
- C13–C15 (books, arts, museums) add €0 to the total because their deduction rates aren't confirmed
