'use strict';

/**
 * PayPal: the payment data comes from the browser, so its processing channel is
 * never used and the payment must be for the order's amount and currency.
 */

var assert = require('chai').assert;
var sinon = require('sinon');
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();
var withSiteMarker = require('../support/siteMarker').withSiteMarker;

var CARTRIDGE = '../../Cartridges/int_checkoutcom_sfra/cartridge';
var constants = require(CARTRIDGE + '/config/constants');

/**
 * The real orderGuard payment checks (isPaidAmount, isPaymentFor, isLive), over the given ckoHelper.
 * @param {Object} ckoHelper The ckoHelper fake (getAmount, getFormattedPrice)
 * @returns {Object} orderGuard
 */
function realOrderGuard(ckoHelper) {
    return proxyquire(CARTRIDGE + '/scripts/helpers/orderGuard', {
        'dw/system/Logger': { getLogger: function() { return { info: function() {}, warn: function() {}, error: function() {} }; } },
        'dw/order/Order': {},
        'dw/order/OrderMgr': {},
        'dw/object/CustomObjectMgr': {},
        'dw/system/Transaction': {},
        '*/cartridge/scripts/helpers/ckoHelper': ckoHelper,
        '*/cartridge/config/constants': constants,
    });
}

describe('payPalHelper', function() {
    var requests;
    var readBack;
    var accepted;
    var orderGuard;
    var helper;
    var order = {
        orderNo: 'ORDER-1',
        getOrderNo: function() { return 'ORDER-1'; },
        getCurrencyCode: function() { return 'EUR'; },
        getPaymentInstruments: function() { return []; },
    };

    beforeEach(function() {
        requests = [];
        accepted = { id: 'pay_1', reference: 'ORDER-1' };
        readBack = { id: 'pay_1', reference: 'ORDER-1', approved: true, amount: 4500, currency: 'EUR', status: 'Captured' };
        var ckoHelper = withSiteMarker({
            getHost: function() { return ''; },
            formatCustomerIP: function() { return ''; },
            getCustomer: function() { return {}; },
            getValue: function() { return 'sandbox'; },
            getMetadata: function() { return {}; },
            log: function() {},
            _: function(key) { return key; },
            getAmount: function() { return '4500'; },
            paymentResponseValidation: function(response) { return !!response && !!response.reference; },
            gatewayClientRequest: function(service, request) {
                requests.push({ service: service, request: request });

                return service.indexOf('verify') !== -1 ? readBack : accepted;
            },
            getFormattedPrice: function(value) { return String(Math.round(Number(value) * 100)); },
        });
        var real = realOrderGuard(ckoHelper);
        orderGuard = { reversePayment: sinon.spy(), reverseStrayPayments: sinon.spy(), isPaymentFor: real.isPaymentFor, isPaidAmount: real.isPaidAmount, isLive: real.isLive, isRiskFlagged: real.isRiskFlagged };
        helper = proxyquire(CARTRIDGE + '/scripts/helpers/payPalHelper', {
            'dw/system/Transaction': {},
            'dw/order/BasketMgr': {},
            'dw/system/HookMgr': {},
            'dw/order/PaymentMgr': {},
            'dw/web/Resource': {},
            'dw/order/OrderMgr': { getOrder: function() { return order; } },
            'dw/system/Logger': { getLogger: function() { return { error: function() {} }; } },
            'dw/system/Site': { getCurrent: function() { return { getCustomPreferenceValue: function() { return 'pc_site'; } }; } },
            '*/cartridge/scripts/helpers/basketCalculationHelpers': {},
            '*/cartridge/scripts/checkout/checkoutHelpers': {},
            '*/cartridge/scripts/helpers/ckoHelper': ckoHelper,
            '*/cartridge/scripts/helpers/orderGuard': orderGuard,
            '*/cartridge/config/constants': constants,
        });
    });

    /**
     * @returns {Object} The payment result for a browser-sent payment context
     */
    function pay() {
        return helper.handleRequest(JSON.stringify({
            paymentContext_id: 'pct_1',
            payment_request: { processing_channel_id: 'pc_attacker' },
        }), 'CHECKOUTCOM_PAYPAL', 'ORDER-1');
    }

    it('uses the site\'s processing channel, not the browser\'s', function() {
        pay();

        assert.equal(requests[0].request.processing_channel_id, 'pc_site');
        assert.equal(requests[0].request.payment_context_id, 'pct_1');
    });

    it('accepts a payment for the order total', function() {
        var result = pay();

        assert.isFalse(result.error);
        assert.equal(result.transactionID, 'pay_1');
        assert.isFalse(orderGuard.reversePayment.called);
    });

    it('accepts a payment that is still pending, and keeps its order from being exported', function() {
        // The documented 202 response: no reference, amount or approved
        accepted = { id: 'pay_1', status: 'Pending' };
        readBack.status = 'Pending';
        readBack.approved = false;

        var result = pay();

        assert.isFalse(result.error);
        assert.isTrue(result.awaitingPayment);
        assert.equal(result.transactionID, 'pay_1');
        assert.isFalse(orderGuard.reversePayment.called);
    });

    it('still refuses a pending payment for another amount, a declined one, and a request that failed', function() {
        readBack.status = 'Pending';
        readBack.approved = false;
        readBack.amount = 100;
        assert.isTrue(pay().error);

        readBack.amount = 4500;
        readBack.status = 'Declined';
        assert.isTrue(pay().error);

        accepted = 422;
        assert.isTrue(pay().error);
    });

    it('releases a payment for another amount or currency, and fails it', function() {
        readBack.amount = 100;
        assert.isTrue(pay().error);
        assert.isTrue(orderGuard.reversePayment.calledOnce);

        readBack.amount = 4500;
        readBack.currency = 'GBP';
        assert.isTrue(pay().error);
        assert.isTrue(orderGuard.reversePayment.calledTwice);
    });

    it('releases whatever was taken when the payment cannot be read back', function() {
        readBack = null;

        assert.isTrue(pay().error);
        assert.isTrue(orderGuard.reverseStrayPayments.calledWith('ORDER-1'));
    });
});
