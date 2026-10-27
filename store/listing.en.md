# Chrome Web Store listing (en)

Second listing language: English. Suggested category: Productivity → Tools. Price: free this season.

## Name

`e-Fatura Rescue`

(The Portuguese listing uses the subtitle `e-Fatura Rescue: classifica as faturas pendentes por si`; see `listing.pt.md`.)

## Short description (max 132 characters)

```
Sorts your pending e-Fatura invoices into IRS deduction categories and presses the buttons. You submit. Not affiliated with AT.
```

## Detailed description

```
e-Fatura Rescue sorts the pending invoices on e-Fatura for you.

Every year, e-Fatura shows dozens of invoices with pending information. The portal has no bulk edit, so you pick a category for each invoice, one by one.

e-Fatura Rescue does this work on the "resolver pendências" page:

• It reads each pending invoice and its VAT lines.
• It looks up the merchant's registered activity (CAE).
• It picks one of the portal's 16 categories with Jev, TypeSafe AI's classifier.
• When confidence is above 80%, it presses that category's button.
• When it is not sure, it marks the row amber with its best guess and the runner-up. The choice is yours.

What the extension never does
• It never presses "Submeter". You check the rows and submit when you are ready.
• It never presses "Todas" on the same-sector pop-up. It answers "Só esta".
• It presses a button only if the button's label matches the expected category.
• It does not change a row you already set by hand. Your pick always wins.

Limits to know
• The portal shows at most the 50 most recent pending invoices. If you have more, run it again after you submit.
• New merchants need a nif.pt lookup. Those rows can stay amber, and are checked again when the lookup arrives.
• The euro amount the extension shows is an estimate with the 2025 rules. It is not a refund guarantee. Check it in the Portal das Finanças IRS simulator.

Privacy
Your invoices stay in your browser. For each invoice, the extension sends our server only the merchant's tax number, the share of each VAT rate, an exempt flag and how many invoices from the same merchant are already in each category. It does not send amounts, dates, invoice numbers, your name or your NIF. There are no accounts. Full privacy policy: {{PRIVACY_URL}}

Free this season. No keys or account needed.

Interface in Portuguese, with English as a second language.

e-Fatura Rescue is an independent project. Not affiliated with the Autoridade Tributária e Aduaneira or the Portal das Finanças.

Decisions by Jev (TypeSafe AI).

Support: {{SUPPORT_EMAIL}}
```

> TODO-VERIFY: the "Só esta" behaviour and the page check depend on the final extension. If the page check ships, add under "What the extension never does": "If the portal changes, it stops filling in and tells you."
> TODO-VERIFY: if the GitHub repo is public, add "Open source: https://github.com/clementiano9/efatura-rescue".

## Screenshot captions (5, 1280x800)

Use the test page with the sample invoices. Do not show a real taxpayer's NIF, name or address.

1. **Panel after a run.** Green rows filled in and one amber row to check.
   Caption: `Fills in the clear invoices. The unsure ones stay amber for you.`
2. **An open amber row.** Best guess and runner-up with their percentages, and the "Use …" button.
   Caption: `When it is not sure, it shows the top two guesses and leaves the choice to you.`
3. **The reason on a green row.** The category sentence under the row.
   Caption: `Each choice comes with its reason: the category sentence Jev picked.`
4. **Summary with the euro estimate**, and the portal's "Submeter" button not yet pressed.
   Caption: `Shows an estimate of your deductions. You press Submeter.`
5. **Extension settings.** The daily-totals switch and the line "Not affiliated with the Autoridade Tributária".
   Caption: `No accounts, no keys. Only the merchant's NIF and the VAT shares leave your browser.`

> TODO-VERIFY: screenshots 4 and 5 depend on the final panel and settings page.

## Test instructions for the reviewer

Paste into the dashboard's test-instructions field:

```
The extension works only on one page of the Portuguese tax portal (faturas.portaldasfinancas.gov.pt, "resolver pendências"). That page needs a Portuguese taxpayer login (NIF and password, or the state's digital mobile key), so we cannot give you a test account.

1. Video of a full run on the real portal, with the taxpayer's data blurred: {{REVIEW_VIDEO_URL}}

2. Test page: {{MOCK_URL}} is a copy of the "resolver pendências" page with 11 sample invoices (same row IDs, buttons and paging as the real page; sample merchants only, no real taxpayer data).
   a. Install the extension and open {{MOCK_URL}}.
   b. Press "Classificar faturas pendentes" in the extension panel.
   c. Most rows turn green with a category button pressed. One or two turn amber with a best guess and a runner-up.
   d. The extension never presses "Submeter". Pressing it on the test page does nothing.
   e. The panel and the settings page show "Not affiliated with the Autoridade Tributária".

No account, API key or payment is needed. The extension calls only our server ({{PROXY_HOST}}), which accepts requests from the published extension ID.

Contact: {{SUPPORT_EMAIL}}
```

> TODO-VERIFY (blocking): how the reviewer reaches the test page. The fixture today is `demo/fixture.ts` served on `http://localhost:3210`, which a reviewer cannot run. Options: (a) host the fixture at a public URL and add that one match to the store build's content scripts, which the reviewer will see as an extra site; (b) give only the video. Decide with the extension owner; the text above assumes (a).
> TODO-VERIFY: the panel button label ("Classificar faturas pendentes") and the English settings text depend on the final extension.
> TODO-VERIFY: the proxy must allow the published extension ID's origin, or the reviewer's test fails with amber rows only.

## Support contact

`{{SUPPORT_EMAIL}}`
