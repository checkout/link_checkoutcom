'use strict';

/**
 * Checkout.com Flow configuration.
 *
 * Every Flow specific preference id and static value lives here so the Flow
 * component stays self contained: it never mutates config/constants.js, which is
 * shared with the card, APM, Apple Pay and Google Pay integrations.
 */
var ckoFlowConfig = {
    /* Payment method and processor registered by this component */
    PAYMENT_METHOD_ID: 'CHECKOUTCOM_FLOW',
    PAYMENT_PROCESSOR_ID: 'CHECKOUTCOM_FLOW',

    /* Site preference ids */
    CKO_FLOW_ENABLED: 'ckoFlowEnabled',
    CKO_FLOW_APPEARANCE: 'ckoFlowAppearance',
    CKO_FLOW_MATCH_STOREFRONT: 'ckoFlowMatchStorefront',
    CKO_FLOW_PAYMENT_METHODS: 'ckoFlowPaymentMethods',
    CKO_FLOW_DISPLAY_MODE: 'ckoFlowDisplayMode',
    CKO_FLOW_SURCHARGE_ENABLED: 'ckoFlowSurchargeEnabled',
    CKO_FLOW_SURCHARGE_AMOUNT: 'ckoFlowSurchargeAmount',
    CKO_FLOW_LEVEL_THREE: 'ckoFlowLevelThreeEnabled',
    CKO_FLOW_COMMODITY_CODE: 'ckoFlowCommodityCode',

    /* Product custom attribute: overrides the site's commodity code */
    PRODUCT_COMMODITY_CODE: 'ckoCommodityCode',

    /* card_category of the cards that carry the surcharge, and the order line that holds it */
    SURCHARGED_CARD_CATEGORY: 'COMMERCIAL',
    SURCHARGE_LINE_ITEM_ID: 'CKO_CARD_SURCHARGE',

    /* Values of the ckoFlowDisplayMode preference */
    DISPLAY_MODE_INLINE: 'inline',
    DISPLAY_MODE_PAGE: 'page',
    DISPLAY_MODE_CARD: 'card',

    /*
     * Methods the card display mode can offer besides cards: those that send the
     * shopper to another page. The form is hidden when the order is placed, so a
     * method with its own button (Apple Pay, Google Pay, PayPal, Klarna), or that
     * shows a code or waits for an app in the form (Blik, WeChat Pay), cannot be
     * paid with there.
     */
    CARD_DISPLAY_REDIRECT_METHODS: ['alipay_cn', 'alipay_hk', 'bancontact', 'benefit', 'dana', 'eps', 'gcash',
        'ideal', 'kakaopay', 'knet', 'mobilepay', 'multibanco', 'octopus', 'p24', 'qpay', 'swish', 'tng',
        'truemoney', 'twint', 'vipps'],

    /* Checkout Web Components (Flow) ES module bundle */
    COMPONENTS_URL: 'https://checkout-web-components.checkout.com/index.js',

    /* Values accepted by the environment option of loadCheckoutWebComponents() */
    ENVIRONMENT_SANDBOX: 'sandbox',
    ENVIRONMENT_PRODUCTION: 'production',

    /* Prefix of the LocalServiceRegistry ids used to create payment sessions */
    SESSION_SERVICE_PREFIX: 'cko.flow.sessions.',

    /* Service id used to read a payment back from the gateway (GET /payments/{id}) */
    VERIFY_SERVICE_PREFIX: 'cko.verify.charges.',

    // The lookups of the shopper's return URLs (HandleReturn, HandleFail) run on
    // a service of their own, so they can never suspend the one that settles
    // orders, webhooks and polling
    RETURN_VERIFY_SERVICE_PREFIX: 'cko.verify.returns.',

    /* Service id used to release funds when the order cannot be completed */
    VOID_SERVICE_PREFIX: 'cko.transaction.void.',

    /*
     * Payment statuses returned by GET /payments/{id} that mean the shopper has
     * paid (or committed to pay) and the order may be placed.
     */
    APPROVED_STATUSES: ['Authorized', 'Captured', 'Card Verified', 'Paid'],

    /*
     * Statuses that are not final yet. Delayed notification methods such as
     * Multibanco or Fawry land here: the order is placed as NOT PAID and the
     * existing Checkout.com webhook handlers settle it later.
     */
    PENDING_STATUSES: ['Pending'],

    /* Gateway response codes that represent an approved authorization */
    APPROVED_RESPONSE_CODES: ['10000', '10100', '10200'],
};

/*
 * Module exports
 */
module.exports = ckoFlowConfig;
