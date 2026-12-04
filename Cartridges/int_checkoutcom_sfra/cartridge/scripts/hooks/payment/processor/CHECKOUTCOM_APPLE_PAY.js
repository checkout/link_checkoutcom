'use strict';

var Status = require('dw/system/Status');

/** Utility **/
var applePayHelper = require('*/cartridge/scripts/helpers/applePayHelper');
var Transaction = require('dw/system/Transaction');
var ckoHelper = require('*/cartridge/scripts/helpers/ckoHelper');

/**
 * A request-like object over the session, for orderGuard.screenOrder: the
 * Apple Pay hooks get no SFRA request (req.session.privacyCache is session.privacy).
 * @returns {Object} The request
 */
function sessionRequest() {
    return {
        session: {
            privacyCache: {
                set: function(key, value) { session.privacy[key] = value; }, // eslint-disable-line no-undef
            },
        },
    };
}

/**
 * Authorize the Apple Pay payment of an order the platform created from the
 * basket. The same gates as CheckoutServices-PlaceOrder and the express
 * routes apply before anything is sent to Checkout.com: Apple Pay enabled,
 * the session not blocked by fraud detection, and the merchant's fraud hook
 * (a fail creates no payment; a flag is recorded on the order, which is then
 * placed not confirmed). event.isTrusted comes from the browser and decides
 * nothing.
 * @param {dw.order.Order} order The order
 * @param {Object} event The ApplePayPaymentAuthorizedEvent
 * @returns {dw.system.Status} OK when the payment is authorized
 */
exports.authorizeOrderPayment = function(order, event) {
    var Logger = require('dw/system/Logger');
    var PaymentMgr = require('dw/order/PaymentMgr');
    var orderGuard = require('*/cartridge/scripts/helpers/orderGuard');

    if (!order || !event || !event.payment || !event.payment.token) {
        return new Status(Status.ERROR);
    }

    if (!ckoHelper.getValue('ckoApplePayEnabled')) {
        Logger.getLogger('checkoutcom').warn('Apple Pay payment for order {0} refused: Apple Pay is disabled.', order.orderNo);

        return new Status(Status.ERROR);
    }

    // eslint-disable-next-line no-undef
    if (session.privacy.fraudDetectionStatus) {
        Logger.getLogger('checkoutcom').warn('Apple Pay payment for order {0} refused: the session is blocked by fraud detection.', order.orderNo);

        return new Status(Status.ERROR);
    }

    // Before the payment: a rejected order never holds one
    var fraudDetectionStatus = orderGuard.screenOrder(sessionRequest(), order, order);

    if (fraudDetectionStatus.status === 'fail') {
        return new Status(Status.ERROR);
    }

    Transaction.wrap(function() {
        /* eslint-disable no-param-reassign */
        order.custom.orderProcessedByABCorNAS = ckoHelper.getNasEnabled();
        /* eslint-enable no-param-reassign */
    });

    // Payment request
    var result = applePayHelper.handleRequest(
        event.payment.token.paymentData,
        'CHECKOUTCOM_APPLE_PAY',
        order.orderNo
    );

    if (result.error) {
        // An error does not prove nothing was charged (a timeout, a lost
        // response): the order is failed, then whatever it holds is released
        orderGuard.failAndRelease(order);

        return new Status(Status.ERROR);
    }

    Transaction.wrap(function() {
        order.removeAllPaymentInstruments();

        var paymentInstrument = order.createPaymentInstrument('CHECKOUTCOM_APPLE_PAY', order.getTotalGrossPrice());

        paymentInstrument.paymentTransaction.setTransactionID(result.transactionID || '');
        paymentInstrument.paymentTransaction.setPaymentProcessor(PaymentMgr.getPaymentMethod('CHECKOUTCOM_APPLE_PAY').getPaymentProcessor());
    });

    return new Status(Status.OK);
};

/**
 * After the payment is authorized: send the shopper to CKOMain-ApplePayConfirm,
 * which places the order only once the payment recorded on it, read back from
 * Checkout.com, pays it. The order is not placed here: this hook may run in
 * the platform's own transaction.
 * @param {dw.order.Order} order The order
 * @returns {dw.extensions.applepay.ApplePayHookResult} The redirect
 */
exports.placeOrder = function(order) {
    var ApplePayHookResult = require('dw/extensions/applepay/ApplePayHookResult');
    var URLUtils = require('dw/web/URLUtils');

    return new ApplePayHookResult(
        new Status(Status.OK),
        URLUtils.https('CKOMain-ApplePayConfirm', 'ID', order.orderNo, 'token', order.orderToken)
    );
};

exports.getRequest = function(basket, req) {
    var currentLocale = ckoHelper.getSiteCurrentCountryCode();
    if(currentLocale === 'SA') {
        req.supportedNetworks.push('mada');
    }
    session.custom.applepaysession = 'yes';  // eslint-disable-line
};

exports.shippingContactSelected = function(basket, event, response) {
    var ShippingHelpers = require('*/cartridge/scripts/checkout/shippingHelpers');
    var COHelpers = require('*/cartridge/scripts/checkout/checkoutHelpers');
    var TotalsModel = require('*/cartridge/models/totals');
    // eslint-disable-next-line no-useless-escape
    var formatMoneyReg = /\d*\.?\d+|\d*\,?\d/g;

    if (basket.shipments && basket.shipments[0]) {
        var applicableShippingMethods = ShippingHelpers.getApplicableShippingMethods(basket.shipments[0], null, basket);
        var filteredShippingMethods = [];

        // eslint-disable-next-line guard-for-in, no-restricted-syntax
        for (var key in applicableShippingMethods) {
            var applicableShippingMethod = applicableShippingMethods[key];
            var cost = applicableShippingMethod.shippingCost.match(formatMoneyReg) ? applicableShippingMethod.shippingCost.match(formatMoneyReg).join('') : '0.00';

            if (applicableShippingMethod.ID) {
                var filteredShippingMethod = {
                    identifier: applicableShippingMethod.ID,
                    amount: cost,
                    label: applicableShippingMethod.displayName,
                    detail: applicableShippingMethod.description,
                };
                filteredShippingMethods.push(filteredShippingMethod);
            }
        }

        var productLineItemTotal = response.lineItems[0];

        ShippingHelpers.selectShippingMethod(basket.shipments[0], applicableShippingMethods[0].ID);

        COHelpers.recalculateBasket(basket);

        var productDiscountTotal = 0;
        var productLineItems = basket.getProductLineItems();
        for (var index = 0; index < productLineItems.length; index++) {
            var productLineItem = productLineItems[index];
            var priceAdjustments = productLineItem.getPriceAdjustments();
            for (var i = 0; i < priceAdjustments.length; i++) {
                var priceAdjustment = priceAdjustments[i];
                // eslint-disable-next-line operator-assignment
                productDiscountTotal = productDiscountTotal + priceAdjustment.priceValue;
            }
        }

        var totalsModel = new TotalsModel(basket);
        var discounts = totalsModel.shippingLevelDiscountTotal.value + totalsModel.orderLevelDiscountTotal.value + (productDiscountTotal * -1);

        var applePayLineItems = [
            productLineItemTotal,
            {
                amount: basket.shippingTotalPrice.value,
                label: basket.shipments[0].shippingMethod.displayName,
                type: 'final',
            },
            {
                amount: basket.totalTax.value,
                label: 'Tax',
                type: 'final',
            },
        ];

        if (discounts > 0) {
            var discount = {
                amount: '-' + discounts.toString(),
                label: 'Discounts',
                type: 'final',
            };
            applePayLineItems.push(discount);
        }

        response.shippingMethods = filteredShippingMethods;
        response.lineItems = applePayLineItems;
        // eslint-disable-next-line no-useless-escape
        response.total.amount = totalsModel.grandTotal.replace(/[^\d\.\,\s]+/g, '');
    }

    return;
};
