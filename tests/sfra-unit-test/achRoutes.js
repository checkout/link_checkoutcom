'use strict';

/**
 * CKOMain-GetPlaidLinkToken / ProcessAchPayment act only on an ACH order of
 * the current shopper: the order number and token of an MB WAY, Bizum or
 * redirect order (or another shopper's order) change nothing, call no
 * service and reverse no payment.
 */

var assert = require('chai').assert;
var sinon = require('sinon');
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();

var CARTRIDGE = '../../Cartridges/int_checkoutcom_sfra/cartridge';
var constants = require(CARTRIDGE + '/config/constants');

describe('CKOMain ACH routes: only an ACH order of this shopper', function() {
    var routes;
    var orderGuard;
    var plaid;
    var order;
    var methods;

    beforeEach(function() {
        routes = {};
        methods = ['CHECKOUTCOM_ACH'];
        order = {
            orderNo: 'ORDER-1',
            orderToken: 'tok',
            getOrderNo: function() { return 'ORDER-1'; },
            getCustomer: function() { return { getID: function() { return 'shopper'; }, isAuthenticated: function() { return false; } }; },
            getPaymentInstruments: function(method) {
                var list = methods.filter(function(m) { return !method || m === method; }).map(function(m) {
                    return { getPaymentMethod: function() { return m; }, paymentTransaction: { transactionID: null } };
                });

                return { toArray: function() { return list; } };
            },
        };
        orderGuard = {
            isOpen: function() { return true; },
            isPlaced: function() { return false; },
            reload: function(o) { return o; },
            failOrder: sinon.spy(),
            failAndRelease: sinon.spy(),
            reverseStrayPayments: sinon.spy(),
            reversePayment: sinon.spy(),
            recordTransaction: sinon.spy(),
        };
        plaid = sinon.stub().returns({ status: 'ERROR', errorMessage: 'refused' });

        var route = function(name) {
            routes[name] = arguments[arguments.length - 1];
        };

        proxyquire(CARTRIDGE + '/controllers/CKOMain', {
            server: { get: route, post: route, use: route, middleware: { https: function() {} }, exports: function() { return {}; } },
            'dw/order/OrderMgr': { getOrder: function() { return order; } },
            'dw/order/BasketMgr': {},
            'dw/order/PaymentMgr': { getPaymentMethod: function() { return { getPaymentProcessor: function() { return {}; } }; } },
            'dw/system/Site': { getCurrent: function() { return { getCustomPreferenceValue: function() { return 'x'; } }; } },
            'dw/web/Resource': { msg: function(key) { return key; } },
            'dw/system/Transaction': { wrap: function(fn) { return fn(); } },
            'dw/system/Logger': { getLogger: function() { return { warn: function() {}, error: function() {}, info: function() {} }; } },
            'dw/util/Locale': {},
            'dw/web/URLUtils': { url: function() { return ''; } },
            '*/cartridge/scripts/cart/cartHelpers': {},
            '*/cartridge/scripts/helpers/basketCalculationHelpers': {},
            '*/cartridge/models/cart': function() {},
            '*/cartridge/scripts/helpers/eventsHelper': {},
            '*/cartridge/scripts/middleware/csrf': {},
            '*/cartridge/scripts/services/plaid': { sandbox: function() { return { call: plaid }; }, live: function() { return { call: plaid }; } },
            '*/cartridge/scripts/helpers/ckoHelper': { getValue: function() { return 'sandbox'; }, log: function() {} },
            '*/cartridge/scripts/helpers/paymentHelper': {
                PAYMENT_ERRORS: { INVALID: 'invalid' },
                getPaymentErrorUrl: function() { return 'error-url'; },
            },
            '*/cartridge/scripts/helpers/orderGuard': orderGuard,
            '*/cartridge/config/ckoApmFilterConfig': {},
            '*/cartridge/config/ckoMadaConfig': {},
            '*/cartridge/config/constants': constants,
        });
    });

    /**
     * @param {string} customerId The session customer
     * @returns {Object} The request
     */
    function request(customerId) {
        return {
            form: { orderNo: 'ORDER-1', token: 'tok', publicToken: 'public-1', accountId: 'acc-1' },
            currentCustomer: { raw: { ID: customerId } },
        };
    }

    ['GetPlaidLinkToken', 'ProcessAchPayment'].forEach(function(name) {
        it(name + ' refuses an MB WAY order with no side effect', function() {
            var res = { json: sinon.spy() };

            methods = ['CHECKOUTCOM_MBWAY'];
            routes[name](request('shopper'), res, function() {});

            assert.isTrue(res.json.firstCall.args[0].error);
            assert.isFalse(plaid.called);
            assert.isFalse(orderGuard.failOrder.called);
            assert.isFalse(orderGuard.failAndRelease.called);
            assert.isFalse(orderGuard.reverseStrayPayments.called);
        });

        it(name + ' refuses an order mixing ACH with another Checkout.com method', function() {
            var res = { json: sinon.spy() };

            methods = ['CHECKOUTCOM_ACH', 'CHECKOUTCOM_CARD'];
            routes[name](request('shopper'), res, function() {});

            assert.isTrue(res.json.firstCall.args[0].error);
            assert.isFalse(plaid.called);
        });

        it(name + ' refuses another shopper\'s ACH order with no side effect', function() {
            var res = { json: sinon.spy() };

            routes[name](request('someone-else'), res, function() {});

            assert.isTrue(res.json.firstCall.args[0].error);
            assert.isFalse(plaid.called);
            assert.isFalse(orderGuard.failOrder.called);
            assert.isFalse(orderGuard.failAndRelease.called);
        });

        it(name + ' goes ahead for the shopper\'s own ACH order', function() {
            var res = { json: sinon.spy() };

            methods = ['CHECKOUTCOM_ACH', 'GIFT_CERTIFICATE'];
            routes[name](request('shopper'), res, function() {});

            assert.isTrue(plaid.calledOnce);
        });
    });
});
