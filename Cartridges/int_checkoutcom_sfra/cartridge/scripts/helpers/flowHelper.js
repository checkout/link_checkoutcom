'use strict';

/* API Includes */
var Logger = require('dw/system/Logger');
var Money = require('dw/value/Money');
var Resource = require('dw/web/Resource');
var Site = require('dw/system/Site');
var StringUtils = require('dw/util/StringUtils');
var TaxMgr = require('dw/order/TaxMgr');
var Transaction = require('dw/system/Transaction');
var URLUtils = require('dw/web/URLUtils');

/* Utility */
var ckoHelper = require('*/cartridge/scripts/helpers/ckoHelper');

/* Configuration */
var constants = require('*/cartridge/config/constants');
var flowConfig = require('*/cartridge/config/ckoFlowConfig');

/* Services */
var flowSessions = require('*/cartridge/scripts/services/flowSessions');
var phoneHelper = require('*/cartridge/scripts/helpers/phoneHelper');

/**
 * Checkout.com Flow helper.
 *
 * Builds and submits the payment session that the Checkout Web Components (Flow)
 * bundle renders on the storefront, and reads payments back from the gateway so
 * the SFRA order can be settled once the shopper has paid.
 *
 * This helper only ever reads from ckoHelper; it does not extend or replace it,
 * which keeps the card / APM integrations untouched.
 */
var flowHelper = {
    /**
     * Check whether the Flow component is switched on for the current site.
     * @returns {boolean} True when Flow is enabled
     */
    isEnabled: function() {
        return ckoHelper.getValue(flowConfig.CKO_FLOW_ENABLED) === true;
    },

    /**
     * Check whether Flow is mounted inline in the checkout place order step, rather
     * than on the separate CKOFlow-Show page. Inline is the default, including when
     * the preference has not been imported yet.
     * @returns {boolean} True when Flow is displayed inline
     */
    isInlineDisplay: function() {
        return this.getDisplayMode() !== flowConfig.DISPLAY_MODE_PAGE;
    },

    /**
     * Check whether the card is entered in the payment step and paid when the
     * order is placed. Inline is then the fallback, after the order is placed.
     * @returns {boolean} True for the card form in the payment step
     */
    isCardDisplay: function() {
        return this.isEnabled() && this.getDisplayMode() === flowConfig.DISPLAY_MODE_CARD;
    },

    /**
     * @returns {string} The Flow Display Mode, inline when it is not set
     */
    getDisplayMode: function() {
        var mode = ckoHelper.getValue(flowConfig.CKO_FLOW_DISPLAY_MODE);

        // Enum preferences come back as dw.value.EnumValue, so compare its value
        var value = mode && mode.value !== undefined ? mode.value : mode;

        return String(value || flowConfig.DISPLAY_MODE_INLINE);
    },

    /**
     * Resolve the Checkout Web Components environment from the cartridge mode.
     * @returns {string} Either "sandbox" or "production"
     */
    getEnvironment: function() {
        return ckoHelper.getValue(constants.CKO_MODE) === 'live'
            ? flowConfig.ENVIRONMENT_PRODUCTION
            : flowConfig.ENVIRONMENT_SANDBOX;
    },

    /**
     * Get the public key the storefront uses to initialise Flow.
     * @returns {string} The ABC or NAS public key for the current mode
     */
    getPublicKey: function() {
        return ckoHelper.getAccountKeys().publicKey;
    },

    /**
     * Get the locale Flow should render in, as a BCP 47 tag.
     * @returns {string} The locale, for example "en-GB"
     */
    getLocale: function() {
        return ckoHelper.getLanguage();
    },

    /**
     * Get the optional appearance overrides configured in Business Manager.
     * Invalid JSON is logged and ignored so a bad value never breaks checkout.
     * @returns {Object|null} The parsed appearance object, or null
     */
    getAppearance: function() {
        var appearance = ckoHelper.getValue(flowConfig.CKO_FLOW_APPEARANCE);

        if (!appearance) {
            return null;
        }

        try {
            return JSON.parse(appearance);
        } catch (e) {
            Logger.getLogger('checkoutcom').warn(
                'Invalid Flow appearance JSON configured; it is ignored.'
            );

            return null;
        }
    },

    /**
     * Check if Flow takes its look from the storefront. It is on by default, so
     * also when the preference is not there yet.
     * @returns {boolean} False only when the merchant turned it off
     */
    isStorefrontMatched: function() {
        return ckoHelper.getValue(flowConfig.CKO_FLOW_MATCH_STOREFRONT) !== false;
    },

    /**
     * Get the payment methods Flow is allowed to offer.
     * An empty preference lets the gateway decide, which is the recommended setup.
     * @returns {Array|null} The list of payment method identifiers, or null
     */
    getEnabledPaymentMethods: function() {
        var configured = ckoHelper.getValue(flowConfig.CKO_FLOW_PAYMENT_METHODS);

        if (!configured) {
            return null;
        }

        var methods = configured.split(',').map(function(method) {
            return method.trim();
        }).filter(function(method) {
            return method.length > 0;
        });

        return methods.length > 0 ? methods : null;
    },

    /**
     * Get the payment methods of the form in the payment step (card display mode):
     * cards, and the redirect methods the merchant listed in Flow Payment Methods.
     * Without a list it is cards only.
     * @returns {Array} The list of payment method identifiers
     */
    getCardDisplayMethods: function() {
        var redirects = flowConfig.CARD_DISPLAY_REDIRECT_METHODS;

        return ['card'].concat((this.getEnabledPaymentMethods() || []).filter(function(method) {
            return redirects.indexOf(method) !== -1;
        }));
    },

    /**
     * Check whether Flow payments should be captured automatically: the
     * cartridge wide Auto capture preference, as for every other method.
     * @returns {boolean} True when the payment should be captured
     */
    isCaptureEnabled: function() {
        return ckoHelper.getValue(constants.CKO_AUTO_CAPTURE) === true;
    },

    /**
     * Build the line items sent with the payment session.
     * Buy Now Pay Later methods rendered by Flow require them to reconcile the
     * basket, so shipping and tax are added as their own items to keep the sum
     * of the items equal to the session amount. The name/quantity/unit_price/
     * total_amount/reference/type shape matches the one the Sequra and Tabby
     * helpers already send to the gateway.
     *
     * unit_of_measure is added when the product has a sales unit. No tax_amount:
     * Klarna refuses item taxes it cannot reconcile, and this endpoint takes no tax_rate.
     *
     * With full Level 3 data (isLevelThreeEnabled) the items are the products only,
     * each with its tax_amount: the schemes add processing.tax_amount and
     * processing.shipping_amount to them.
     * @param {dw.order.Order} order The order instance
     * @param {boolean} [withSurcharge] Add the order's commercial card surcharge as an item
     * @param {boolean} [withoutProcessing] The session has no processing data (card form in
     *     the payment step), so shipping and tax stay items
     * @returns {Array} The list of items
     */
    getItems: function(order, withSurcharge, withoutProcessing) {
        var levelThree = !withoutProcessing && this.isLevelThreeEnabled();
        var surcharge = this.getAppliedSurcharge(order);
        var currency = order.getCurrencyCode();
        var items = [];
        var iterator = order.getProductLineItems().iterator();

        while (iterator.hasNext()) {
            var lineItem = iterator.next();

            if (lineItem.getProductID() === flowConfig.SURCHARGE_LINE_ITEM_ID) {
                // Added below, and only when the payment carries it
                continue; // eslint-disable-line no-continue
            }

            var quantity = lineItem.getQuantityValue();
            // The price after every discount, the line's share of the whole-order ones
            // included (getAdjustedPrice leaves those out)
            var proratedPrice = lineItem.getProratedPrice().getValue();
            var totalAmount = parseInt(ckoHelper.getFormattedPrice(proratedPrice.toFixed(2), currency), 10);

            var item = {
                name: lineItem.getProductName(),
                quantity: quantity,
                unit_price: quantity > 0 ? Math.round(totalAmount / quantity) : totalAmount,
                total_amount: totalAmount,
                reference: lineItem.getProductID(),
                type: 'physical',
            };
            var lineTax = levelThree ? this.getLineTax(lineItem, proratedPrice) : null;
            var product = lineItem.getProduct();
            var unit = product ? this.getUnitOfMeasure(product.getUnit()) : null;

            if (lineTax !== null) {
                item.tax_amount = parseInt(ckoHelper.getFormattedPrice(lineTax.toFixed(2), currency), 10);
            }

            if (unit) {
                item.unit_of_measure = unit;
            }

            if (levelThree) {
                this.addLevelThreeData(item, lineItem, currency);
            }

            items.push(item);
        }

        // Shipping is a separate item so the items add up to the session amount
        var shippingTotal = order.getAdjustedShippingTotalPrice();
        var shippingValue = shippingTotal && shippingTotal.available ? shippingTotal.getValue() : 0;
        if (shippingValue >= 0.01 && !levelThree) {
            var shippingAmount = parseInt(ckoHelper.getFormattedPrice(shippingValue.toFixed(2), currency), 10);

            items.push({
                name: Resource.msg('cko.flow.item.shipping', 'cko', null),
                quantity: 1,
                unit_price: shippingAmount,
                total_amount: shippingAmount,
                reference: 'shipping',
                type: 'shipping_fee',
            });
        }

        // Under a gross taxation policy the tax is already part of the item
        // prices, so it is only added as its own item for net taxation.
        var totalTax = order.getTotalTax();
        var isNetTaxation = TaxMgr.getTaxationPolicy() === TaxMgr.TAX_POLICY_NET;
        if (isNetTaxation && !levelThree && totalTax && totalTax.available && totalTax.getValue() > 0) {
            var taxAmount = parseInt(
                ckoHelper.getFormattedPrice(totalTax.getValue().toFixed(2), currency),
                10
            );

            items.push({
                name: Resource.msg('cko.flow.item.tax', 'cko', null),
                quantity: 1,
                unit_price: taxAmount,
                total_amount: taxAmount,
                reference: 'tax',
                type: 'tax',
            });
        }

        if (withSurcharge && surcharge > 0) {
            var surchargeAmount = parseInt(ckoHelper.getFormattedPrice(surcharge.toFixed(2), currency), 10);

            items.push({
                name: Resource.msg('cko.flow.surcharge.label', 'cko', null),
                quantity: 1,
                unit_price: surchargeAmount,
                total_amount: surchargeAmount,
                reference: 'surcharge',
            });
        }

        return items;
    },

    /**
     * Whether the session carries the full Level 3 data. Only under net taxation:
     * the schemes' item totals exclude tax.
     * @returns {boolean} True when it is switched on and possible
     */
    isLevelThreeEnabled: function() {
        return ckoHelper.getValue(flowConfig.CKO_FLOW_LEVEL_THREE) === true
            && TaxMgr.getTaxationPolicy() === TaxMgr.TAX_POLICY_NET;
    },

    /**
     * A line's tax after every discount: the tax of its adjusted price, reduced as
     * the price is by the line's share of the whole-order discounts.
     * @param {dw.order.ProductLineItem} lineItem The line
     * @param {number} proratedPrice Its price after every discount
     * @returns {number|null} The tax, or null when it is not known
     */
    getLineTax: function(lineItem, proratedPrice) {
        var tax = lineItem.getAdjustedTax();
        var adjustedPrice = lineItem.getAdjustedPrice().getValue();

        if (!tax || !tax.available) {
            return null;
        }

        return adjustedPrice > 0 ? (tax.getValue() * proratedPrice) / adjustedPrice : tax.getValue();
    },

    /**
     * Complete an item for Level 3: total_amount is unit_price x quantity less
     * discount_amount, and the name, reference and unit have the schemes' limits.
     * @param {Object} item The item, with its total_amount (changed)
     * @param {dw.order.ProductLineItem} lineItem The order line
     * @param {string} currency The currency code
     */
    addLevelThreeData: function(item, lineItem, currency) {
        /* eslint-disable no-param-reassign */
        var fullPrice = parseInt(ckoHelper.getFormattedPrice(lineItem.getPrice().getValue().toFixed(2), currency), 10);
        var product = lineItem.getProduct();
        var code = (product && product.custom && product.custom[flowConfig.PRODUCT_COMMODITY_CODE])
            || ckoHelper.getValue(flowConfig.CKO_FLOW_COMMODITY_CODE);

        if (item.quantity > 0) {
            // Rounded up, so the discount is never negative
            item.unit_price = Math.ceil(Math.max(fullPrice, item.total_amount) / item.quantity);
            item.discount_amount = (item.unit_price * item.quantity) - item.total_amount;
        }

        item.name = String(item.name || '').slice(0, 26);
        // The end of a long product ID is what tells the variants apart
        item.reference = String(item.reference || '').slice(-12);
        item.unit_of_measure = item.unit_of_measure || 'EACH';

        if (code) {
            item.commodity_code = String(code).trim().slice(0, 12);
        }
        /* eslint-enable no-param-reassign */
    },

    /**
     * @param {string} unit A product's sales unit (Product.unit)
     * @returns {string|null} The unit of measure code, upper case, or null when it isn't one
     */
    getUnitOfMeasure: function(unit) {
        var value = unit ? String(unit).trim() : '';

        return /^[A-Za-z]{1,12}$/.test(value) ? value.toUpperCase() : null;
    },

    /**
     * Visa and Mastercard Level 2 data for the session: the order number (the
     * order exists when the session is created) and, with Level 3 data on, the
     * order's tax and shipping totals. Sent on the session so payments captured at
     * once carry it. The totals are left out otherwise: the session is also Klarna's,
     * which refuses an order tax the items do not carry (tax_amount_invalid).
     * @param {dw.order.Order} order The order instance
     * @returns {Object|null} processing.order_id, tax_amount, shipping_amount and, for Level 3, duty_amount
     */
    getLevelTwoProcessing: function(order) {
        var currency = order.getCurrencyCode();
        var processing = {};
        var toMinor = function(money) {
            return money && money.available
                ? parseInt(ckoHelper.getFormattedPrice(money.getValue().toFixed(2), currency), 10)
                : null;
        };
        var tax = toMinor(order.getTotalTax());
        var shipping = toMinor(order.getAdjustedShippingTotalPrice());

        if (order.getOrderNo() && String(order.getOrderNo()).length <= 15) {
            processing.order_id = String(order.getOrderNo());
        }

        if (this.isLevelThreeEnabled()) {
            if (tax !== null) {
                processing.tax_amount = tax;
            }

            if (shipping !== null) {
                processing.shipping_amount = shipping;
            }

            // Required by Level 3; B2C Commerce charges no import or export duty
            processing.duty_amount = 0;
        }

        return Object.keys(processing).length > 0 ? processing : null;
    },

    /**
     * The commercial card surcharge set in Business Manager, as a percentage of
     * the order total: "2.8" is 2.8%.
     *
     * The surcharge is a line of the order itself (a product line item without a
     * catalog product, and without tax), so the order total is always the amount charged: the
     * payment checks, webhooks, captures, refunds and exports follow from it.
     * @returns {number} The percentage, 0 when it is off or not valid
     */
    getSurchargePercentage: function() {
        if (ckoHelper.getValue(flowConfig.CKO_FLOW_SURCHARGE_ENABLED) !== true) {
            return 0;
        }

        var configured = String(ckoHelper.getValue(flowConfig.CKO_FLOW_SURCHARGE_AMOUNT) || '').trim();
        // Business Manager refuses other values too (the regex of the preference),
        // but not an empty one, nor values set before that rule was imported
        var percentage = /^\d{1,3}(\.\d{1,2})?$/.test(configured) ? Number(configured) : 0;

        if (percentage <= 0 || percentage > 100) {
            Logger.getLogger('checkoutcom').error(
                'Flow surcharge is enabled but its percentage "{0}" is not valid (for example 2.8): no surcharge is applied.',
                configured
            );

            return 0;
        }

        return percentage;
    },

    /**
     * @param {dw.order.Order} order The order
     * @returns {number} The surcharge for a commercial card: the percentage of the
     *     order total without surcharge, rounded to the currency's minor unit
     */
    calculateSurcharge: function(order) {
        var total = order.getTotalGrossPrice().getValue() - this.getAppliedSurcharge(order);
        // Order amounts are sent with at most two decimals (ckoHelper.getAmount)
        var units = Math.min(ckoHelper.getCkoFormatedValue(order.getCurrencyCode()), 100);
        // toFixed(6) drops the floating point noise before rounding
        var minor = Math.round(Number(((total * units * this.getSurchargePercentage()) / 100).toFixed(6)));

        return minor / units;
    },

    /**
     * @param {string} cardCategory The card_category of the card metadata
     * @returns {boolean} True for a commercial card
     */
    isSurchargedCategory: function(cardCategory) {
        return String(cardCategory || '').toUpperCase() === flowConfig.SURCHARGED_CARD_CATEGORY;
    },

    /**
     * @param {dw.order.LineItemCtnr} container An order or basket
     * @returns {dw.order.ProductLineItem|null} Its surcharge line, or null
     */
    getSurchargeLineItem: function(container) {
        var lines = container ? container.getProductLineItems().iterator() : null;

        while (lines && lines.hasNext()) {
            var line = lines.next();

            if (line.getProductID() === flowConfig.SURCHARGE_LINE_ITEM_ID) {
                return line;
            }
        }

        return null;
    },

    /**
     * @param {dw.order.LineItemCtnr} container An order or basket
     * @returns {number} The surcharge it carries, 0 when none
     */
    getAppliedSurcharge: function(container) {
        var lineItem = this.getSurchargeLineItem(container);

        return (lineItem && lineItem.getPriceValue()) || 0;
    },

    /**
     * Set the order's surcharge for the card about to be charged: added for a
     * commercial card, removed for any other payment (a retry with another card).
     * @param {dw.order.LineItemCtnr} order An order still waiting for its payment, or
     *     the basket given back after a failed one
     * @param {number} amount The surcharge, 0 for none
     */
    applySurcharge: function(order, amount) {
        var lineItem = this.getSurchargeLineItem(order);

        if (lineItem ? amount > 0 && lineItem.getPriceValue() === amount : amount === 0) {
            return;
        }

        Transaction.wrap(function() {
            if (amount > 0) {
                var label = Resource.msg('cko.flow.surcharge.label', 'cko', null);

                lineItem = lineItem || order.createProductLineItem(flowConfig.SURCHARGE_LINE_ITEM_ID, order.getDefaultShipment());
                lineItem.setProductName(label);
                lineItem.setLineItemText(label);
                lineItem.setPriceValue(amount);
                lineItem.updateTax(0);
            } else {
                order.removeProductLineItem(lineItem);
            }

            order.updateTotals();

            // Captures are recorded with the instrument's amount
            var instruments = order.getPaymentInstruments(flowConfig.PAYMENT_METHOD_ID).toArray();

            if (instruments.length > 0) {
                instruments[0].getPaymentTransaction().setAmount(order.getTotalGrossPrice());
            }
        });
    },

    /**
     * What a commercial card costs, as shown to the shopper before paying.
     * @param {dw.order.LineItemCtnr} order The order, or the basket in the payment step
     * @returns {Object|null} The label, and the formatted surcharge, total with it and
     *     total without it; null when no surcharge is configured
     */
    getSurchargeSummary: function(order) {
        if (this.getSurchargePercentage() === 0) {
            return null;
        }

        var currency = order.getCurrencyCode();
        var amount = this.calculateSurcharge(order);
        var baseTotal = order.getTotalGrossPrice().getValue() - this.getAppliedSurcharge(order);

        return {
            label: Resource.msg('cko.flow.surcharge.label', 'cko', null),
            amount: StringUtils.formatMoney(new Money(amount, currency)),
            total: StringUtils.formatMoney(new Money(baseTotal + amount, currency)),
            baseTotal: StringUtils.formatMoney(new Money(baseTotal, currency)),
        };
    },

    /**
     * The message shown as soon as the shopper enters a commercial card.
     * @param {dw.order.LineItemCtnr} order The order, or the basket in the payment step
     * @returns {string} The message, empty when no surcharge is configured
     */
    getSurchargeNotice: function(order) {
        var summary = this.getSurchargeSummary(order);

        return summary ? Resource.msgf('cko.flow.surcharge.notice', 'cko', null, summary.amount, summary.total) : '';
    },

    /**
     * Whether the order carries the surcharge that the card really charged calls
     * for. The category sent with the payment comes from the browser, which can
     * change it (or have Flow pay without CKOFlow-Submit): the category
     * Checkout.com reports for the payment decides.
     * @param {dw.order.Order} order The order
     * @param {Object} payment The payment read back from Checkout.com
     * @returns {boolean} False when the surcharge is missing, or not due
     */
    isSurchargeCorrect: function(order, payment) {
        var source = payment && payment.source ? payment.source : {};
        var isApplied = this.getAppliedSurcharge(order) > 0;

        if (!isApplied && this.getSurchargePercentage() === 0) {
            return true;
        }

        // Wallets never carry the surcharge: their category is not known before they pay
        if (source.card_wallet_type) {
            return !isApplied;
        }

        if (!source.card_category) {
            // Not a card, or a card Checkout.com has no category for
            if (isApplied) {
                Logger.getLogger('checkoutcom').warn('Flow order {0}: the card category of payment {1} is not known, the surcharge could not be verified.', order.getOrderNo(), payment.id);
            }

            return true;
        }

        return this.isSurchargedCategory(source.card_category) === isApplied;
    },

    /**
     * Note on an order why its payment was refused for its surcharge.
     * @param {dw.order.Order} order The order
     * @param {Object} payment The payment read back from Checkout.com
     */
    noteSurchargeMismatch: function(order, payment) {
        var source = payment.source || {};
        var message = 'Payment ' + payment.id + ' (' + (source.card_category || 'unknown') + ' card) was refused and released: '
            + 'the order total ' + (this.getAppliedSurcharge(order) > 0 ? 'includes' : 'does not include')
            + ' the commercial card surcharge, which does not match the card or the amount paid.';

        Logger.getLogger('checkoutcom').warn('Flow order {0}: {1}', order.getOrderNo(), message);

        try {
            Transaction.wrap(function() {
                order.addNote('Checkout.com surcharge', message);
            });
        } catch (e) {
            Logger.getLogger('checkoutcom').warn('Flow order {0}: note not added: {1}', order.getOrderNo(), e.message);
        }
    },

    /**
     * @param {dw.order.Order} order The order instance
     * @returns {number} The surcharge the order carries, in minor units
     */
    getSurchargeMinor: function(order) {
        var surcharge = this.getAppliedSurcharge(order);

        return surcharge > 0
            ? parseInt(ckoHelper.getFormattedPrice(surcharge.toFixed(2), order.getCurrencyCode()), 10)
            : 0;
    },

    /**
     * Recursively drop null, undefined and empty string values from a request.
     *
     * SFCC returns null for optional address fields that the shopper left blank
     * (address2, stateCode for countries without states, the phone country code),
     * and the payment sessions API rejects those keys outright rather than
     * ignoring them — a blank address line 2 comes back as
     * "billing_address_address_line2_invalid". Booleans and numbers are kept, so
     * capture: false and risk.enabled: false survive untouched.
     * @param {*} value The value to clean
     * @returns {*} The cleaned value, or undefined when nothing is left
     */
    pruneEmpty: function(value) {
        if (value === null || value === undefined || value === '') {
            return undefined;
        }

        if (value instanceof Array) {
            var list = [];
            for (var i = 0; i < value.length; i += 1) {
                var item = this.pruneEmpty(value[i]);
                if (item !== undefined) {
                    list.push(item);
                }
            }

            return list.length > 0 ? list : undefined;
        }

        if (typeof value === 'object') {
            var cleaned = {};
            var kept = false;

            Object.keys(value).forEach(function(key) {
                var pruned = this.pruneEmpty(value[key]);
                if (pruned !== undefined) {
                    cleaned[key] = pruned;
                    kept = true;
                }
            }, this);

            return kept ? cleaned : undefined;
        }

        return value;
    },

    /**
     * Build the POST /payment-sessions request body for an order.
     * @param {dw.order.Order} order The order instance
     * @returns {Object} The payment session request data
     */
    getSessionRequest: function(order) {
        var billingAddress = order.getBillingAddress();

        // Mirror cardHelper.buildRequest(): the customer is the shared
        // ckoHelper.getCustomer() object, with the billing phone when the order
        // carries one. ckoHelper.getPhone() is not used: it hardcodes
        // country_code: null, which this endpoint rejects with
        // "*_phone_country_code_invalid". phoneHelper sends the calling code
        // only when it can be told, else a bare { number }.
        var customer = ckoHelper.getCustomer(order);
        var phone = phoneHelper.fromAddress(billingAddress);

        if (phone) {
            customer.phone = phone;
        }

        var requestData = {
            // Without the surcharge of an earlier attempt: it depends on the card
            // and is added when that card is submitted (submitPaymentSession)
            amount: parseInt(ckoHelper.getAmount(order), 10) - this.getSurchargeMinor(order),
            currency: order.getCurrencyCode(),
            reference: order.getOrderNo(),
            display_name: ckoHelper.getValue(constants.CKO_BUSINESS_NAME) || ckoHelper.getSiteName(),
            locale: this.getLocale(),
            payment_type: 'Regular',
            billing_descriptor: ckoHelper.getBillingDescriptor(),
            capture: this.isCaptureEnabled(),
            customer: customer,
            // Same address projection the direct integration sends as
            // source.billing_address, which is why it carries no state field.
            billing: {
                address: billingAddress ? ckoHelper.getFormattedBillingAddress(billingAddress) : null,
                phone: phone,
            },
            items: this.getItems(order),
            // Level 2 data, so payments captured at once (auto capture) carry it
            processing: this.getLevelTwoProcessing(order),
            metadata: ckoHelper.getMetadata({}, flowConfig.PAYMENT_PROCESSOR_ID),
            // Only "enabled" is sent. The Flow component gathers the device and
            // network signals itself on the storefront, so the server has nothing
            // to contribute: the device block that cardHelper/apmHelper send to
            // /payments is both unnecessary here and rejected by this endpoint
            // ("risk_device_invalid"). The same applies to risk.device_session_id,
            // which the Risk.js integration supplies for the direct card flow.
            risk: {
                enabled: ckoHelper.getValue(constants.CKO_ENABLE_RISK_FLAG) === true,
            },
            '3ds': ckoHelper.get3Ds(),
            success_url: ckoHelper.getReturnUrl('CKOFlow-HandleReturn', order.getOrderNo()),
            failure_url: ckoHelper.getReturnUrl('CKOFlow-HandleFail', order.getOrderNo()),
        };

        // The shipment is optional: digital only baskets have no shipping address.
        // ckoHelper.getShipping() is the same projection the direct integration
        // sends, except that its phone is the shipping address's own (the billing
        // phone when it has none), without the null country code.
        if (order.getDefaultShipment() && order.getDefaultShipment().getShippingAddress()) {
            var shipping = ckoHelper.getShipping(order);
            shipping.phone = phoneHelper.fromAddress(order.getDefaultShipment().getShippingAddress()) || phone;
            requestData.shipping = shipping;
        }

        // Delayed capture is expressed as an absolute timestamp
        if (requestData.capture && ckoHelper.getValue(constants.CKO_AUTO_CAPTURE_TIME) > 0) {
            requestData.capture_on = ckoHelper.getCaptureTime();
        }

        // Mandatory on NAS accounts, rejected on ABC accounts when empty
        var processingChannelId = ckoHelper.getValue(constants.CKO_PROCESSING_CHANNEL_ID);
        if (processingChannelId) {
            requestData.processing_channel_id = processingChannelId;
        }

        // Restricting the methods is optional; by default the gateway decides
        var enabledPaymentMethods = this.getEnabledPaymentMethods();
        if (enabledPaymentMethods) {
            requestData.enabled_payment_methods = enabledPaymentMethods;
        }

        // Strip the optional fields the shopper left blank before sending
        return this.pruneEmpty(requestData);
    },

    /**
     * Build the POST /payment-sessions request body of the card form in the
     * payment step. There is no order yet: the amount, reference, return URLs,
     * customer, addresses and items are the basket's or placeholders here, and
     * the order's when the payment is submitted (submitPaymentSession).
     * @param {dw.order.Basket} basket The shopper's basket
     * @returns {Object|null} The request data, or null when the basket cannot be paid for yet
     */
    getCardSessionRequest: function(basket) {
        var shipment = basket.getDefaultShipment();
        var address = basket.getBillingAddress() || (shipment ? shipment.getShippingAddress() : null);
        var total = basket.getTotalGrossPrice();
        // Both come from the steps before the payment. Flow needs the email to
        // offer Remember Me, and uses the phone when there is one
        var phone = phoneHelper.fromAddress(basket.getBillingAddress())
            || phoneHelper.fromAddress(shipment ? shipment.getShippingAddress() : null);

        if (!address || !address.getCountryCode() || !address.getCountryCode().value
            || !total || !total.available || total.getValue() <= 0) {
            return null;
        }

        return this.pruneEmpty({
            amount: parseInt(ckoHelper.getAmount(basket), 10),
            currency: basket.getCurrencyCode(),
            reference: basket.getUUID(),
            display_name: ckoHelper.getValue(constants.CKO_BUSINESS_NAME) || ckoHelper.getSiteName(),
            locale: this.getLocale(),
            payment_type: 'Regular',
            capture: this.isCaptureEnabled(),
            customer: { email: basket.customerEmail, phone: phone },
            billing: { address: { country: address.getCountryCode().value } },
            metadata: ckoHelper.getMetadata({}, flowConfig.PAYMENT_PROCESSOR_ID),
            risk: { enabled: ckoHelper.getValue(constants.CKO_ENABLE_RISK_FLAG) === true },
            '3ds': ckoHelper.get3Ds(),
            processing_channel_id: ckoHelper.getValue(constants.CKO_PROCESSING_CHANNEL_ID),
            enabled_payment_methods: this.getCardDisplayMethods(),
            success_url: ckoHelper.getReturnUrl('CKOFlow-HandleReturn', basket.getUUID()),
            failure_url: ckoHelper.getReturnUrl('CKOFlow-HandleFail', basket.getUUID()),
        });
    },

    /**
     * Create the payment session of the card form in the payment step.
     * @param {dw.order.Basket} basket The shopper's basket
     * @returns {Object} An object holding either the session or an error flag
     */
    createCardSession: function(basket) {
        var requestData = this.getCardSessionRequest(basket);

        return requestData ? this.sendSessionRequest(requestData) : { error: true, session: null };
    },

    /**
     * Create a payment session for an order.
     * @param {dw.order.Order} order The order instance
     * @returns {Object} An object holding either the session or an error flag
     */
    createPaymentSession: function(order) {
        return this.sendSessionRequest(this.getSessionRequest(order));
    },

    /**
     * Send a POST /payment-sessions request.
     * @param {Object} requestData The request data
     * @returns {Object} An object holding either the session or an error flag
     */
    sendSessionRequest: function(requestData) {
        ckoHelper.log(
            flowConfig.PAYMENT_PROCESSOR_ID + ' ' + Resource.msg('cko.request.data', 'cko', null),
            requestData
        );

        var mode = ckoHelper.getValue(constants.CKO_MODE) === 'live' ? 'live' : 'sandbox';
        var service = flowSessions[mode](flowConfig.SESSION_SERVICE_PREFIX + mode + '.service');

        var response = service.call(requestData);

        if (response.status !== 'OK' || !response.object || !response.object.id) {
            Logger.getLogger('checkoutcom').error(
                'Flow payment session could not be created for {0}: {1}',
                requestData.reference,
                response.errorMessage || response.msg || 'unknown error'
            );

            return { error: true, session: null };
        }

        ckoHelper.log(
            flowConfig.PAYMENT_PROCESSOR_ID + ' ' + Resource.msg('cko.response.data', 'cko', null),
            response.object
        );

        return { error: false, session: response.object };
    },

    /**
     * Pay a payment session for the order total, with the surcharge when the
     * card is commercial (POST /payment-sessions/{id}/submit). The order is
     * updated first, so whatever happens to the response the order total is the
     * amount that was charged.
     * @param {dw.order.Order} order The order instance
     * @param {string} sessionId The payment session id
     * @param {string} sessionData The session_data of the Flow handleSubmit callback
     * @param {string} cardCategory The card_category of the submitted card, empty for other methods
     * @param {boolean} [isCardForm] The session was created from the basket, for the card
     *     form in the payment step: everything the order fixes is sent now
     * @returns {Object} An object holding either the submit response, unmodified, or an error flag
     *     (unverified when the payment may have gone through)
     */
    submitPaymentSession: function(order, sessionId, sessionData, cardCategory, isCardForm) {
        this.applySurcharge(order, this.isSurchargedCategory(cardCategory) ? this.calculateSurcharge(order) : 0);

        var requestData = {};

        if (isCardForm) {
            var orderData = this.getSessionRequest(order);

            // The fields /submit accepts; the Level 2 data (processing) is not one of them
            ['customer', 'billing', 'shipping', 'billing_descriptor', 'capture', 'capture_on',
                'metadata', '3ds', 'success_url', 'failure_url'].forEach(function(field) {
                requestData[field] = orderData[field];
            });
        }

        requestData.session_data = sessionData;
        requestData.amount = parseInt(ckoHelper.getAmount(order), 10);
        requestData.reference = order.getOrderNo();
        requestData.items = this.getItems(order, true, isCardForm);
        requestData = this.pruneEmpty(requestData);

        ckoHelper.log(
            flowConfig.PAYMENT_PROCESSOR_ID + ' ' + Resource.msg('cko.request.data', 'cko', null),
            requestData
        );

        var mode = ckoHelper.getValue(constants.CKO_MODE) === 'live' ? 'live' : 'sandbox';
        var response = flowSessions[mode](
            flowConfig.SESSION_SERVICE_PREFIX + mode + '.service',
            '/' + encodeURIComponent(sessionId) + '/submit'
        ).call(requestData);

        if (response.status !== 'OK' || !response.object) {
            Logger.getLogger('checkoutcom').error(
                'Flow payment session could not be submitted for order {0}: {1}',
                order.getOrderNo(),
                response.errorMessage || response.msg || 'unknown error'
            );

            // Refused (4xx) or never sent: no money moved. Anything else, a
            // timeout above all, may have been paid: the shopper must not retry
            var refused = response.error >= 400 && response.error < 500;
            var notSent = ['RATE_LIMITED', 'CIRCUIT_BROKEN', 'DISABLED', 'CONFIG_PROBLEM']
                .indexOf(String(response.unavailableReason)) !== -1;

            return { error: true, unverified: !refused && !notSent, payment: null };
        }

        ckoHelper.log(
            flowConfig.PAYMENT_PROCESSOR_ID + ' ' + Resource.msg('cko.response.data', 'cko', null),
            response.object
        );

        return { error: false, payment: response.object };
    },

    /**
     * Read a payment back from the gateway (GET /payments/{id}).
     * @param {string} paymentId The payment or payment session id
     * @param {Object} [options] returnRoute: looked up for a return URL, on the service of the return routes
     * @returns {Object|null} The payment data, or null when it cannot be read
     */
    getPaymentDetails: function(paymentId, options) {
        if (!paymentId) {
            return null;
        }

        var prefix = options && options.returnRoute ? flowConfig.RETURN_VERIFY_SERVICE_PREFIX : flowConfig.VERIFY_SERVICE_PREFIX;
        var serviceId = prefix + ckoHelper.getValue(constants.CKO_MODE) + '.service';

        var payment = ckoHelper.gatewayClientRequest(serviceId, { paymentToken: paymentId }, 'GET');

        if (!payment || typeof payment !== 'object' || !payment.id) {
            return null;
        }

        // Another site's payment for the same order number is never applied here
        if (!ckoHelper.isOwnSitePayment(payment)) {
            Logger.getLogger('checkoutcom').warn('Flow payment {0} was created by another site: ignored.', payment.id);

            return null;
        }

        return payment;
    },

    /**
     * Check whether a payment read from the gateway is approved.
     * @param {Object} payment The payment data
     * @returns {boolean} True when the order may be placed as paid
     */
    isApproved: function(payment) {
        if (!payment || !payment.status) {
            return false;
        }

        if (flowConfig.APPROVED_STATUSES.indexOf(payment.status) === -1) {
            return false;
        }

        // approved is absent on some alternative payment methods; when it is
        // present it is authoritative.
        if (Object.prototype.hasOwnProperty.call(payment, 'approved') && payment.approved === false) {
            return false;
        }

        if (Object.prototype.hasOwnProperty.call(payment, 'response_code')
            && flowConfig.APPROVED_RESPONSE_CODES.indexOf(payment.response_code) === -1) {
            return false;
        }

        return true;
    },

    /**
     * Check whether a payment is still awaiting a delayed shopper action, such as
     * a Multibanco or Fawry voucher being paid at a later date.
     * @param {Object} payment The payment data
     * @returns {boolean} True when the payment is pending
     */
    isPending: function(payment) {
        return !!payment && flowConfig.PENDING_STATUSES.indexOf(payment.status) !== -1;
    },

    /**
     * Check that a payment really belongs to an order before it is trusted.
     * Guards against a tampered payment id being replayed against another order.
     * @param {Object} payment The payment data
     * @param {dw.order.Order} order The order instance
     * @returns {boolean} True when the payment matches the order
     */
    matchesOrder: function(payment, order) {
        if (!payment || !order || !ckoHelper.isOwnSitePayment(payment)) {
            return false;
        }

        if (payment.reference !== order.getOrderNo()) {
            Logger.getLogger('checkoutcom').warn(
                'Flow payment {0} references {1} but was returned for order {2}.',
                payment.id,
                payment.reference,
                order.getOrderNo()
            );

            return false;
        }

        var expectedAmount = parseInt(ckoHelper.getAmount(order), 10);
        var paidAmount = parseInt(payment.amount, 10);

        if (!Number.isNaN(paidAmount) && paidAmount !== expectedAmount) {
            Logger.getLogger('checkoutcom').warn(
                'Flow payment {0} is for {1} but order {2} totals {3}.',
                payment.id,
                paidAmount,
                order.getOrderNo(),
                expectedAmount
            );

            return false;
        }

        if (payment.currency && payment.currency !== order.getCurrencyCode()) {
            return false;
        }

        return true;
    },

    /**
     * Release an authorization that cannot be turned into a placed order.
     * Best effort only: a failure is logged and swallowed because the order is
     * failed either way and the Checkout.com webhooks remain the source of truth.
     * @param {string} paymentId The payment id to void
     * @param {string} orderNo The order number, used for logging only
     */
    voidPayment: function(paymentId, orderNo) {
        if (!paymentId) {
            return;
        }

        try {
            var serviceId = flowConfig.VOID_SERVICE_PREFIX
                + ckoHelper.getValue(constants.CKO_MODE) + '.service';

            ckoHelper.gatewayClientRequest(serviceId, {
                chargeId: paymentId,
                reference: orderNo,
            });
        } catch (e) {
            Logger.getLogger('checkoutcom').error(
                'Flow payment {0} for order {1} could not be voided: {2}',
                paymentId,
                orderNo,
                e.message
            );
        }
    },

    /**
     * Build the view data of the card form in the payment step. The order and
     * the cancel link come with the CheckoutServices-PlaceOrder response.
     * @param {Object} session The payment session returned by the gateway
     * @returns {Object} The Flow view data
     */
    getCardViewData: function(session) {
        var appearance = this.getAppearance();
        var percentage = this.getSurchargePercentage();
        var hasSurcharge = percentage > 0;

        return {
            cardForm: true,
            componentsUrl: flowConfig.COMPONENTS_URL,
            publicKey: this.getPublicKey(),
            environment: this.getEnvironment(),
            locale: this.getLocale(),
            appearanceJson: appearance ? JSON.stringify(appearance) : '',
            matchStorefront: this.isStorefrontMatched(),
            paymentSessionJson: JSON.stringify(session),
            orderNo: '',
            completeUrl: URLUtils.https('CKOFlow-Complete').toString(),
            submitUrl: URLUtils.https('CKOFlow-Submit').toString(),
            surchargeUrl: hasSurcharge ? URLUtils.https('CKOFlow-SurchargeNotice').toString() : '',
            // Shown when the amounts cannot be read
            surchargeFallbackNotice: hasSurcharge ? Resource.msgf('cko.flow.surcharge.notice.percentage', 'cko', null, percentage) : '',
            surchargeCategory: flowConfig.SURCHARGED_CARD_CATEGORY,
        };
    },

    /**
     * Build the view data the Flow page needs to boot the web components bundle.
     * @param {dw.order.Order} order The order instance
     * @param {Object} session The payment session returned by the gateway
     * @returns {Object} The Flow view data
     */
    getViewData: function(order, session) {
        var appearance = this.getAppearance();
        var surchargeNotice = this.getSurchargeNotice(order);

        return {
            // Only with a surcharge does the storefront submit through CKOFlow-Submit
            submitUrl: surchargeNotice ? URLUtils.https('CKOFlow-Submit').toString() : '',
            surchargeNotice: surchargeNotice,
            surchargeCategory: flowConfig.SURCHARGED_CARD_CATEGORY,
            componentsUrl: flowConfig.COMPONENTS_URL,
            publicKey: this.getPublicKey(),
            environment: this.getEnvironment(),
            locale: this.getLocale(),
            appearanceJson: appearance ? JSON.stringify(appearance) : '',
            matchStorefront: this.isStorefrontMatched(),
            paymentSessionJson: JSON.stringify(session),
            orderNo: order.getOrderNo(),
            completeUrl: URLUtils.https('CKOFlow-Complete').toString(),
            failureUrl: URLUtils.https('CKOFlow-HandleFail', 'ref', order.getOrderNo()).toString(),
            siteName: Site.getCurrent().getName(),
        };
    },
};

/*
 * Module exports
 */
module.exports = flowHelper;
