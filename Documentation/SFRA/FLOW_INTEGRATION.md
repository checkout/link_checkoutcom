# Checkout.com Flow for SFRA

Flow is Checkout.com's drop-in payment component ([Checkout Web Components](https://www.checkout.com/docs/payments/accept-payments/flow)).
It renders every payment method enabled on the Checkout.com account — cards, wallets,
Buy Now Pay Later, local methods — from a single embedded form, and handles 3DS,
redirects and wallet sheets itself.

This component lives alongside the existing integrations. **Nothing in the direct SFRA
integration (Card, APM, Apple Pay, Google Pay, PayPal, Klarna, Alma, MB WAY, SeQura, Bizum, Tabby, ACH) is changed or
replaced.** Flow is registered as one more payment method and can be switched on or off
independently of the others.

> Flow and the individual Checkout.com payment methods both offer the same underlying
> methods, so merchants normally enable *either* Flow *or* the direct methods, not both.
> Having both enabled works, but shoppers will see the same method twice.

---

## Architecture

Flow is an order-first integration, which means the SFRA order always exists before any
money moves and the Checkout.com `reference` is always the real SFCC order number.

```
Billing step              Place Order                       Place order step         Confirmation
───────────────────────────────────────────────────────────────────────────────────────────────
Shopper picks the   →  CheckoutServices-PlaceOrder  →  CKOFlow-Session (AJAX)   →  Order-Confirm
"Checkout.com Flow"    creates the order and calls     POST /payment-sessions;
tab                    the Authorize hook, which       Flow is mounted inline
                       returns flowSessionUrl (and     below the payment summary
                       CKOFlow-Show as fallback)
                                                       Shopper pays
                                                          │
                                        ┌─────────────────┴──────────────────┐
                                        │                                    │
                              onPaymentCompleted                   offsite redirect
                                        │                                    │
                              CKOFlow-Complete (AJAX)          CKOFlow-HandleReturn (GET)
                                        └─────────────────┬──────────────────┘
                                                          │
                                        GET /payments/{id}, verify, place order
```

Both settlement routes converge on `flowPaymentHelper.completeOrder()`, which re-reads the
payment from the gateway, checks that its `reference`, `amount` and `currency` match the
order, and only then places it. If the order cannot be placed the authorization is voided
so the shopper's funds are never stranded.

Because `reference` is the order number, the existing `CKOMain-HandleWebhook` handlers
settle Flow payments (captures, refunds, voids, delayed `payment_approved`) with no extra
work — the metadata carries `payment_processor: CHECKOUTCOM_FLOW`.

### Why Flow is mounted after Place Order

SFRA takes the payment authorization server side, during `CheckoutServices-PlaceOrder`,
while Flow takes it client side. Creating the order first and only then mounting Flow is
what lets both be true at once.

Where Flow is shown is chosen with the `ckoFlowDisplayMode` preference.

**Inline (default).** After Place Order, `js/flow/flowInline.js` (bundled into `checkout.js`) fetches the payment
session from `CKOFlow-Session` and mounts Flow in a panel below the payment summary, on the
same checkout page. Because the order now exists and the basket has been consumed, the
step *Edit* buttons and *Place Order* are hidden; the panel's cancel link
(`CKOFlow-HandleFail`) fails the order and restores the basket. A shopper who reloads or
leaves the page gets their basket back from the existing `Cart-Show` / `Cart-MiniCart`
reclaim.

**Separate page.** The shopper is redirected to `CKOFlow-Show`, a standalone Flow page.
In inline mode that page is also used as the fallback whenever the inline mount is not
possible (for example a network error while fetching the session), so
an order can always still be paid for.

**Card form in the payment step** (`card`). The card is entered before the review step and
charged when the order is placed:

1. In the payment step, `js/flow/flowCard.js` gets a payment session made from the basket
   (`CKOFlow-CardSession`) and mounts Flow without its pay button.
2. *Next: Place Order* checks the card form. It stays on the page, hidden, in the review step.
3. *Place Order* creates the order, then submits the form. `CKOFlow-Submit` pays the session
   with the order's number, total, addresses, items and return URLs. 3D Secure opens over the
   checkout page.

What is different in this mode:

- **Cards, and redirect methods on request.** With `ckoFlowPaymentMethods` empty it is cards
  only. Methods that send the shopper to another page can be added there, for example
  `card,ideal,bancontact`: `alipay_cn`, `alipay_hk`, `bancontact`, `benefit`, `dana`, `eps`,
  `gcash`, `ideal`, `kakaopay`, `knet`, `mobilepay`, `multibanco`, `octopus`, `p24`, `qpay`,
  `swish`, `tng`, `truemoney`, `twint` and `vipps` (`CARD_DISPLAY_REDIRECT_METHODS` in
  `ckoFlowConfig.js`). The shopper is redirected after *Place Order* and comes back through
  `CKOFlow-HandleReturn` or `CKOFlow-HandleFail`. Test each method on the sandbox first.
- **Not possible in this mode**, and left out even when listed: methods with their own button
  (Apple Pay, Google Pay, PayPal, Klarna), and those that show a code or wait for an app inside
  the form (Blik, Bizum, MB WAY, WeChat Pay, PayNow), because the form is hidden by then. They
  need the `inline` or `page` mode.
- **The methods offered** depend on the country and currency when the form is loaded: the
  billing address, or the shipping address until there is one.
- **Remember Me.** The session carries the shopper's email and phone (the billing phone, or the
  shipping one), so Flow can offer Remember Me when it is enabled on the Checkout.com account.
- **A declined card** fails the order, restores the basket and returns to the payment step,
  where the card is entered again.
- **Reloading the page** clears the card. On the review step, or when the card form could not
  be loaded, placing the order shows Flow below the payment summary, as in the `inline` mode.
- **Level 2 data** (`processing.*`) is not sent: Checkout.com does not accept it when a
  session is submitted, and the order does not exist when it is created.

### Storefront style

With `ckoFlowMatchStorefront` on (the default), `js/flow/flowTheme.js` reads the storefront's
styles just before Flow is mounted and passes them as the Flow `appearance` option. This works
in every display mode. It reads them from hidden elements with the standard SFRA classes:

| Flow | Storefront |
|------|------------|
| Background, text | What is around the form |
| Fields: font, colours, border, corners | `.form-control` |
| Field labels: font | `.form-control-label` |
| Pay button: font, colours, corners | `.btn.btn-primary` |
| Secondary text, errors, box border | `.text-muted`, `.invalid-feedback`, `.card` |

The values in `ckoFlowAppearance` win over these, one by one: `{"button":{"fontSize":"18px"}}`
changes the size and keeps the storefront's font.

- **Web fonts** are not supported by Flow in the card number, expiry and CVV fields. They use
  the next font of the storefront's `font-family`.
- **Unreadable combinations** are left out. For example, on a dark page with white fields the
  fields take the page background, because Flow has one text colour for both.
- **Stores that do not use the SFRA classes** should set `ckoFlowAppearance`, or change the
  classes in `flowTheme.js`.

---

## Files

### Added

| File | Purpose |
| --- | --- |
| `cartridge/config/ckoFlowConfig.js` | Flow preference ids, service id prefixes and gateway status constants |
| `cartridge/scripts/services/flowSessions.js` | `POST /payment-sessions` service wrapper (sandbox + live) |
| `cartridge/scripts/helpers/flowHelper.js` | Builds the payment session, reads payments back, voids |
| `cartridge/scripts/helpers/flowPaymentHelper.js` | Turns a confirmed payment into a placed order |
| `cartridge/models/productLineItems.js` | Lists the surcharge line on order pages and emails |
| `cartridge/scripts/helpers/phoneHelper.js` | Phones as `{ country_code, number }` for Checkout.com requests |
| `cartridge/scripts/hooks/payment/processor/CHECKOUTCOM_FLOW.js` | `Handle` / `Authorize` |
| `cartridge/scripts/hooks/payment/processor/CHECKOUTCOM_FLOW_form_processor.js` | `processForm` |
| `cartridge/controllers/CKOFlow.js` | `Session`, `Show`, `CardSession`, `SurchargeNotice`, `Submit`, `Complete`, `HandleReturn`, `HandleFail` |
| `cartridge/templates/default/checkout/flow/flowPayment.isml` | The standalone Flow page (fallback) |
| `cartridge/templates/default/checkout/billing/paymentOptions/tabs/flowTab.isml` | Billing step tab |
| `cartridge/templates/default/checkout/billing/paymentOptions/contents/flowContent.isml` | Billing step tab content |
| `cartridge/client/default/js/flow/flowComponent.js` | Loads the bundle, mounts the component, settles the order |
| `cartridge/client/default/js/flow/flowInline.js` | Mounts Flow inline in the place order step |
| `cartridge/client/default/js/flow/flowTheme.js` | Reads the storefront's fonts, colours and borders for the Flow `appearance` option |
| `cartridge/client/default/js/flow/flowCard.js` | Card form in the payment step, submitted when the order is placed |
| `cartridge/client/default/js/flow.js` | Boots the component on the standalone Flow page |
| `cartridge/static/default/css/flow.css` | Flow page, inline panel and tab styles |

### Modified (additive only)

| File | Change |
| --- | --- |
| `cartridge/scripts/hooks.json` | Two new hook registrations |
| `cartridge/controllers/CheckoutServices.js` | `PlaceOrder` passes `flowSessionUrl` through to the client |
| `cartridge/client/default/js/checkout/checkout.js` | Place order step mounts Flow inline when `flowSessionUrl` is returned |
| `.../paymentOptions/paymentOptionsTabs.isml` | One new `isif` block |
| `.../paymentOptions/paymentOptionsContent.isml` | One new `isif` block |
| `cartridge/templates/resources/cko.properties` | New `cko.flow.*` keys |
| `metadata/services.xml` | `cko.flow.sessions.{sandbox,live}` credentials and services |
| `metadata/meta/system-object-definitions.xml` | `ckoFlow*` site preferences and the "CKO [19] Flow Settings" group |
| `metadata/sites/{RefArch,RefArchGlobal}/payment-processors.xml` | `CHECKOUTCOM_FLOW` processor |
| `metadata/sites/{RefArch,RefArchGlobal}/payment-methods.xml` | `CHECKOUTCOM_FLOW` method, disabled by default |

---

## Installation

1. **Build and upload the cartridge**

   ```bash
   npm run build
   npm run upload:sfra
   ```

   `npm run build` compiles `client/default/js/flow.js` to
   `static/default/js/flow.js`, the same way the MB WAY, Bizum and ACH scripts are built.

   To rebuild `Cartridges.zip` after changing anything under `Cartridges/`, commit the
   changes (including the compiled files) and run this from the repository root:

   ```bash
   git archive --format=zip -o Cartridges.zip HEAD:Cartridges
   ```

   The archive is built from the last commit, so uncommitted changes are left out. The
   cartridge folders sit at its top level, so it can be unzipped directly in the code
   version's folder over WebDAV.

2. **Import the metadata** in Business Manager
   (_Administration → Site Development → Site Import & Export_).

   Import `metadata.zip` from the repository root. The same file is used for a **new
   install** and for **upgrading** an existing one (for example to add Flow): there is no
   separate Flow or upgrade package. It installs the whole cartridge in one pass — Flow
   and every individual Checkout.com payment method.

   `metadata.zip` is safe to re-import over an existing configuration:

   - **Payment methods ship without an `enabled-flag`.** New methods, such as
     `CHECKOUTCOM_FLOW` on an upgrade, are created disabled, and methods that already
     exist keep whatever the merchant set. Step 3 is where you choose what to enable.
   - **Service credentials ship without `user-id` / `password`.** The secret key is read
     from the site preferences at runtime, so there is nothing to set there, and an
     import never blanks a value.
   - **No site preference values are shipped.** Preference definitions and groups are
     imported, with their defaults, but existing values are left alone.

   What an import does still reset to the shipped values: each payment method's name,
   processor and **country / currency restrictions**, and each service's settings
   (enabled, logging, profile, URL). Re-apply any customisation of those after importing.

   To rebuild the archive after changing anything under `metadata/`:

   ```bash
   rm -f metadata.zip && zip -rq metadata.zip metadata -x "*.DS_Store"
   ```

   The archive's root folder name must match the zip file name or BM rejects the import.

3. **Choose Flow or the individual payment methods**
   (_Merchant Tools → Ordering → Payment Methods_).
   - **Flow:** enable `CHECKOUTCOM_FLOW` and leave the individual Checkout.com methods
     (`CHECKOUTCOM_CARD`, `CHECKOUTCOM_APM`, `CHECKOUTCOM_KLARNA`, …) disabled.
     Optionally upload a thumbnail; the billing tab renders without one. Restrict
     countries and currencies here if you need to.
   - **Individual methods:** leave `CHECKOUTCOM_FLOW` disabled and enable the methods
     you want, as in previous releases.

   Switching later is just a matter of flipping these flags; no re-import is needed.

4. **Configure the preferences**
   (_Merchant Tools → Site Preferences → Custom Preferences → Checkout.com Flow Settings_):

   | Preference | Type | Default | Notes |
   | --- | --- | --- | --- |
   | `ckoFlowEnabled` | boolean | `false` | Master switch. The billing tab is hidden while this is off. |
   | `ckoFlowPaymentMethods` | string | empty | Optional comma separated allow-list, e.g. `card,googlepay,klarna`. Empty means "everything enabled on the account". In the `card` display mode: cards, plus the redirect methods listed here. |
   | `ckoFlowMatchStorefront` | boolean | `true` | Flow takes its fonts, colours, borders and rounded corners from the storefront. See [Storefront style](#storefront-style). |
   | `ckoFlowAppearance` | text | empty | Optional JSON for the Flow `appearance` option, e.g. `{"colorAction":"#000000"}`. Its values win over the storefront's. Invalid JSON is logged and ignored. |
   | `ckoFlowDisplayMode` | enum | `inline` | `inline` shows Flow in the checkout place order step, below the payment summary; `page` redirects to the separate Flow page; `card` shows a card form in the payment step (cards only). |
   | `ckoFlowSurchargeEnabled` | boolean | `false` | *Enable Surcharge*: surcharge commercial cards (see [Commercial card surcharge](#commercial-card-surcharge)). |
   | `ckoFlowSurchargeAmount` | string | empty | *Surcharge Amount*: a percentage of the order total, e.g. `2.8` is 2.8%. |
   | `ckoFlowLevelThreeEnabled` | boolean | `false` | *Send Level 3 Data*: the full Level 2 / Level 3 data for US commercial cards. |
   | `ckoFlowCommodityCode` | string | empty | *Commodity Code* sent with Level 3 data for products without their own (`ckoCommodityCode` on the product). |

   Flow reuses the existing cartridge configuration for everything else: `ckoMode`,
   `ckoAutoCapture` and `ckoAutoCaptureTime` (_Checkout.com Payment Settings_),
   the ABC/NAS keys, `ckoProcessingChannelId`, `ckoBusinessName`, the billing descriptor,
   `cko3ds` / `ckoN3ds`, `ckoEnableRiskFlag` and `ckoDebugEnabled`.

   Flow does not use the settings of the individual methods: their *Enable* flags, the
   Google Pay and Apple Pay environment, merchant ID, button style and Google Pay 3D Secure,
   the Tabby and Sequra capture flags, MADA and Risk.js. Each one says so in its Business
   Manager description.

5. **Set the service credentials**. The imported services point at
   `https://api.sandbox.checkout.com/payment-sessions` and
   `https://api.checkout.com/payment-sessions`. The secret key is taken from the site
   preferences at runtime, so the credential user id and password stay empty. If you use
   a regional endpoint, `ckoRegionEndPoint` is applied to these services too.

6. **Keep the webhook configured.** Flow payments use the same
   `CKOMain-HandleWebhook` endpoint as the rest of the cartridge; no additional webhook
   is needed. *Webhook Authentication* (CKO [4] Payment Settings) decides how a webhook
   is checked:
   - **Authorization header** (the default, the behaviour of earlier versions): the
     `Authorization` header must equal the Private Shared Key. Anyone who learns that
     value can send webhooks of their own.
   - **Signature** (recommended): the `cko-signature` header must be the HMAC-SHA256 of
     the body with the *Webhook Signature Key* (CKO [1] Sandbox Keys / CKO [2] Live Keys),
     the signature key shown on the webhook in the Checkout.com Dashboard. A webhook body
     cannot be forged or altered without that key. Several keys, comma-separated, are
     accepted while you rotate it.
   - **Authorization header and signature**: both checks must pass.

   Set the signature key before switching to *Signature*: until it is set, every webhook
   is refused (401, shown as failed deliveries on the Dashboard).

   A webhook that arrives while the shopper's request is still updating the same order
   can fail with *ORMOptimisticLockingException*. The handler applies it once more,
   reading the order again; if it still conflicts it answers 500, and Checkout.com
   delivers it again later.

---

## Commercial card surcharge

With *Enable Surcharge* on, paying with a card whose `card_category` is `COMMERCIAL` adds
the *Surcharge Amount*, a percentage of the order total (shipping and tax included), to
the amount charged: with `2.8`, an order of £100.00 is charged £102.80. `processing.surcharge_amount` is not used
(Checkout.com supports it for US merchants only): the whole payment amount is updated.

1. `onCardBinChanged` gives the category of the card entered. For a commercial card the
   shopper sees the surcharge and the new total above the payment form, before paying.
2. On Pay, the Flow `handleSubmit` callback posts to `CKOFlow-Submit`. The server adds the
   surcharge to the order, or removes it when the shopper retries with another card, and
   calls `POST /payment-sessions/{id}/submit` with the new order total as `amount`.
3. The payment is verified against the order total, as without a surcharge.

The surcharge is always calculated on the server. With the setting off, Flow submits the
payment itself, except in the `card` display mode, which always uses `CKOFlow-Submit`. In
that mode the surcharge is shown in the payment and review steps: in a notice above the
button, and in the order summary as its own line, with the total including it.

- **On the order** the surcharge is a product line item of its own, `CKO_CARD_SURCHARGE`
  ("Commercial card surcharge"), quantity 1, with no tax and no catalog product. Do not
  create a product with that ID. The order total is the amount charged, so captures, refunds
  and exports include it. Check that your order management system does not try to ship it.
  Order pages and emails list it with the products, and the subtotal includes it. It is
  taken out of the basket given back after a failed payment.
- **Wallets** (Apple Pay, Google Pay) are not surcharged, even with a commercial card: Flow
  does not report its category before the payment, and the wallet has already shown the total.
- **The browser is not trusted.** The category it sends only sets the amount to charge. No
  order is placed until the category Checkout.com reports for the payment agrees with the
  surcharge on the order, and the amount paid includes it. Otherwise the payment is voided
  (or refunded when captured), the order fails with a note, and the shopper is asked to
  enter the card again. When Checkout.com reports no category, the order is placed as it is.
- **Invalid percentage** (`2,8`, `2.8%`, `0`, over 100): Business Manager refuses to save it.
  An empty value can be saved; with *Enable Surcharge* on, no surcharge is applied and an
  error is logged.

---

## Notes and limitations

- **Processing channel.** `ckoProcessingChannelId` is required on NAS accounts. It is
  only sent when set, so ABC accounts are unaffected.
- **Risk / device data.** The session sends `risk.enabled` only. The Flow component
  collects the device and network signals itself on the storefront, so — unlike the
  direct card and APM flows, which send `risk.device.network` and the Risk.js
  `risk.device_session_id` to `/payments` — there is nothing for the server to add.
  `/payment-sessions` rejects those fields (`risk_device_invalid`). `riskJsEnabled` and
  the Risk.js snippet in `htmlHead.isml` are therefore not involved in the Flow flow.
- **Blank optional fields.** SFCC returns `null` for address fields the shopper left
  empty (address line 2, state for countries that have none, the phone country code) and
  `/payment-sessions` rejects those keys rather than ignoring them. `flowHelper.pruneEmpty()`
  strips them from the request; `false` and `0` are preserved. The customer, billing and
  shipping projections themselves are the same `ckoHelper` helpers the direct card
  integration uses.
- **Phone numbers.** SFCC stores a phone as one string; `phoneHelper.js` sends it as
  `{ country_code, number }` when the calling code can be told, and as a bare `{ number }`
  otherwise (`/payment-sessions` rejects a null `country_code`):
  - `+49 30123456`, `+4930123456` and `0049 30123456` all become `+49` / `30123456`;
  - a national number gets the calling code of its address's country only where the
    national (trunk) prefix is known: `030 123456` in Germany becomes `+49` / `30123456`,
    `06 1 234 5678` in Hungary `+36` / `12345678`; Italian numbers keep their leading 0;
  - any other national number is sent as it is (in Côte d'Ivoire, for one, the leading 0
    is part of the number).

  The billing phone is the customer's and the billing address's; the shipping phone is the
  shipping address's own, or the billing phone when it has none.
- **Line items.** Shipping is always sent as its own item, and tax is sent as its own
  item under a net taxation policy, so the items always add up to the session amount.
  BNPL methods rendered by Flow require this. Product amounts are after every discount,
  whole-order discounts included. With *Send Level 3 Data* on, shipping and tax are not items.
- **Visa and Mastercard Level 2 / Level 3 data.** Corporate and purchasing cards can
  qualify for lower interchange when the payment carries enhanced data. Only the values
  the order has are sent:

  | Field | Sent | From |
  | --- | --- | --- |
  | `processing.order_id` | With the payment session (the order exists when it is created) and Business Manager captures of card payments | The order number, up to 15 characters |
  | `processing.tax_amount`, `processing.shipping_amount` | With the payment session when *Send Level 3 Data* is on, and a Business Manager capture of the whole order for a card payment | The order's tax and shipping totals |
  | `items[].tax_amount` | When *Send Level 3 Data* is on | Each product line's tax |
  | `items[].unit_of_measure` | When the product has one | The product's **Unit** in the catalog, as a measure code such as `EACH`, `KILO` or `LITR`; other values are left out |

  The data is on the session, so payments captured at once (*Auto capture*, with no *Auto capture time*) carry it.
  The session is shared by every method Flow offers. Klarna refuses a tax total that the items
  don't carry (`tax_amount_invalid`), and payment sessions accept no tax rate per item, so the
  tax and shipping totals are left out unless *Send Level 3 Data* is on.
  A partial capture sends the order number only, because the order's tax and shipping
  wouldn't be true for part of it. Captures of other methods (Klarna, PayPal, APMs) send no
  Level 2 data.

  **Full Level 3 data** is off by default. Checkout.com documents these programs for US
  domestic payments with commercial cards only. Turn on *Send Level 3 Data* to also send
  `items[].commodity_code`, `items[].discount_amount`, `processing.duty_amount` (always 0) and
  a unit of measure for every product (`EACH` when it has none). Names are cut to 26
  characters and references to the last 12. The items are then the products only, so that
  `amount` = items + `processing.tax_amount` + `processing.shipping_amount`, as the schemes
  require. It has no effect when prices include tax or in the `card` display mode. Set the
  commodity codes, and test any pay later method Flow offers before enabling it. Orders without
  tax don't qualify for Mastercard Level 2: payment sessions don't accept `items[].tax_exempt`.
- **Pending methods.** Delayed notification methods (Multibanco, Fawry, …) return
  `Pending`. The order is placed with payment status *Not Paid* and export status
  *Not exported*, so it is not fulfilled before it is paid. The existing webhook handlers
  mark it paid when the shopper settles the voucher, and its approval or capture makes it
  ready for export; a decline, expiry or cancellation cancels the order. Redirect methods
  that return `Pending` (iDEAL, Bancontact, EPS, P24, Tamara, Alipay+) are handled the
  same way. This needs the webhook to send `payment_approved`, `payment_captured`,
  `payment_declined`, `payment_expired`, `payment_canceled` and `payment_voided`. A payment
  that goes through after its order failed is voided or refunded automatically, with a note
  on the order.
- **Saved cards.** Flow stores credentials on the Checkout.com side, not in the SFCC
  customer wallet. The cartridge's own saved-card feature (`CHECKOUTCOM_CARD`) is
  unchanged and continues to use the SFCC wallet.
- **Browser support.** Checkout Web Components ships as an ES module, so the Flow page
  requires a browser with ES module support. The repository `browserslist` still lists
  `ie >= 10` for the rest of the storefront; IE cannot render Flow. Merchants who must
  support it should keep the direct card integration enabled for those shoppers.
