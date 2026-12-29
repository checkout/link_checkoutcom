'use strict';

/* API Includes */
var Site = require('dw/system/Site');
var Logger = require('dw/system/Logger').getLogger('checkoutcom');

/* Checkout helpers */
var COHelpers = require('*/cartridge/scripts/checkout/checkoutHelpers');

/**
 * The gates of CheckoutServices-PlaceOrder, for the express checkout routes
 * (GooglePay-ExpressCheckout, PayPal-ExpressCheckout): a basket the standard
 * checkout refuses is refused by the express routes too.
 */
var expressCheckoutHelper = {
    /**
     * Whether the merchant offers the express checkout of a payment method.
     * @param {string} paymentMethodId CHECKOUTCOM_GOOGLE_PAY or CHECKOUTCOM_PAYPAL
     * @returns {boolean} True when the express checkout is switched on
     */
    isEnabled: function(paymentMethodId) {
        var site = Site.getCurrent();

        if (paymentMethodId === 'CHECKOUTCOM_GOOGLE_PAY') {
            return !!site.getCustomPreferenceValue('ckoGooglePayEnabled');
        }

        if (paymentMethodId === 'CHECKOUTCOM_PAYPAL') {
            return !!site.getCustomPreferenceValue('ckoPayPalEnabled') && (
                !!site.getCustomPreferenceValue('ckoPayPalEnabledOnPDP')
                || !!site.getCustomPreferenceValue('ckoPayPalEnabledOnMinCart')
                || !!site.getCustomPreferenceValue('ckoPayPalEnabledOnCart')
            );
        }

        return false;
    },

    /**
     * The checks that need no address: the session's fraud block, the express
     * switch and the products. The order validation comes later (isBasketValid).
     * @param {Object} req The request
     * @param {dw.order.Basket} basket The current basket
     * @param {string} paymentMethodId The express payment method
     * @returns {boolean} True when the basket may be ordered
     */
    canOrder: function(req, basket, paymentMethodId) {
        if (!basket || req.session.privacyCache.get('fraudDetectionStatus') || !this.isEnabled(paymentMethodId)) {
            return false;
        }

        var validationHelpers = require('*/cartridge/scripts/helpers/basketValidationHelpers');

        return !validationHelpers.validateProducts(basket).error;
    },

    /**
     * The order validation of PlaceOrder. It refuses a basket without a shipping
     * address, and an express basket has none until the wallet's is copied to it:
     * call it after that.
     * @param {dw.order.Basket} basket The current basket, with its shipping address
     * @returns {boolean} True when the basket is valid
     */
    isBasketValid: function(basket) {
        var hooksHelper = require('*/cartridge/scripts/helpers/hooks');
        var validationOrderStatus = hooksHelper('app.validate.order', 'validateOrder', basket, require('*/cartridge/scripts/hooks/validateOrder').validateOrder);

        return !validationOrderStatus.error;
    },

    /**
     * Create the order from a basket whose express payment instrument is set:
     * only when the payment method applies to this shopper, country and amount,
     * and the payment transactions add up.
     * @param {Object} req The request
     * @param {dw.order.Basket} basket The current basket
     * @returns {dw.order.Order|null} The order, or null when it may not be created
     */
    createOrder: function(req, basket) {
        if (COHelpers.calculatePaymentTransaction(basket).error) {
            Logger.error('Express checkout refused: the payment amount could not be set on the basket.');

            return null;
        }

        if (COHelpers.validatePayment(req, basket).error) {
            var instruments = basket.paymentInstruments;

            Logger.error(
                'Express checkout refused: payment method {0} does not apply (country {1}, amount {2} {3}). Check in Business Manager that it is enabled, and its country, currency, customer group and amount limits.',
                instruments && instruments.length ? instruments[0].paymentMethod : 'none',
                basket.billingAddress && basket.billingAddress.countryCode ? basket.billingAddress.countryCode.value : 'unknown',
                basket.totalGrossPrice.value,
                basket.currencyCode
            );

            return null;
        }

        var order = COHelpers.createOrder(basket) || null;

        if (!order) {
            Logger.error('Express checkout refused: Salesforce could not create the order from the basket (stock, shipping method, totals).');
        }

        return order;
    },
};

module.exports = expressCheckoutHelper;
