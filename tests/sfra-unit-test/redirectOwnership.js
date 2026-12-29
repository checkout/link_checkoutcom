'use strict';

/**
 * CKOMain-HandleReturn / HandleFail: a redirect URL is only a link, so another
 * shopper's order is never failed, its basket never restored into this
 * session, and its confirmation page (with the order token) never shown.
 */

var assert = require('chai').assert;
var sinon = require('sinon');
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();
var withSiteMarker = require('../support/siteMarker').withSiteMarker;

var CARTRIDGE = '../../Cartridges/int_checkoutcom_sfra/cartridge';
var constants = require(CARTRIDGE + '/config/constants');

// A well-formed 3DS session id, as Checkout.com appends it
var SESSION_ID = 'sid_y3oqhf46pyzuxjbcn2giaqnb44';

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

describe('CKOMain redirect ownership', function() {
    var routes;
    var orderGuard;
    var paymentHelper;
    var ckoHelper;
    var order;
    var payment;

    /**
     * Load CKOMain with a fake server that keeps the route handlers.
     */
    function load() {
        routes = {};

        var route = function(name) {
            routes[name] = arguments[arguments.length - 1];
        };
        var server = {
            get: route,
            post: route,
            use: route,
            middleware: { https: function() {} },
            exports: function() { return {}; },
        };

        proxyquire(CARTRIDGE + '/controllers/CKOMain', {
            server: server,
            'dw/order/OrderMgr': { getOrder: function() { return order; } },
            'dw/order/BasketMgr': {},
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
            '*/cartridge/scripts/helpers/ckoHelper': ckoHelper,
            '*/cartridge/scripts/helpers/paymentHelper': paymentHelper,
            '*/cartridge/scripts/helpers/orderGuard': orderGuard,
            '*/cartridge/config/ckoApmFilterConfig': {},
            '*/cartridge/config/ckoMadaConfig': {},
            '*/cartridge/config/constants': constants,
        });
    }

    /**
     * @param {string} customerId The session customer's id
     * @returns {Object} A request for the order's redirect
     */
    function request(customerId) {
        return { querystring: { ref: 'ORDER-1', rt: 'rt-ORDER-1' }, currentCustomer: { raw: { ID: customerId } } };
    }

    beforeEach(function() {
        order = {
            PAYMENT_STATUS_PAID: 2,
            PAYMENT_STATUS_NOTPAID: 0,
            CONFIRMATION_STATUS_CONFIRMED: 2,
            getOrderNo: function() { return 'ORDER-1'; },
            getCurrencyCode: function() { return 'EUR'; },
            getCustomer: function() { return { getID: function() { return 'victim'; } }; },
            getPaymentInstruments: function() { return []; },
            getPaymentStatus: function() { return { getValue: function() { return 0; } }; },
            setPaymentStatus: function() {},
            setConfirmationStatus: function() {},
        };
        payment = { id: 'pay_1', reference: 'ORDER-1', status: 'Declined', amount: 4500, currency: 'EUR' };
        orderGuard = {
            findPayments: sinon.stub().returns({ ok: true, payments: [{ id: 'pay_1' }] }),
            isPlaced: sinon.stub().returns(false),
            isOpen: sinon.stub().returns(true),
            isLive: sinon.stub().returns(true),
            failOrder: sinon.stub().returns(true),
            placeOrder: sinon.spy(function() { return { error: false, order: order }; }),
            reversePayment: sinon.spy(),
            confirmationStatusFor: function() { return 2; },
            recordedPaymentIds: function() { return []; },
            reload: function(o) { return o; },
            isFailed: sinon.stub().returns(false),
            failAndRelease: sinon.stub().returns(true),
        };
        paymentHelper = {
            getConfirmationPageRedirect: sinon.spy(),
            getFailurePageRedirect: sinon.spy(),
            getUnverifiedPageRedirect: sinon.spy(),
        };
        ckoHelper = withSiteMarker({
            getValue: function() { return 'sandbox'; },
            gatewayClientRequest: function() { return payment; },
            redirectPaymentSuccess: function(p) { return p.status === 'Authorized' || p.status === 'Captured'; },
            getAmount: function() { return '4500'; },
            getFormattedPrice: function(value) { return String(Math.round(Number(value) * 100)); },
            checkAndRestoreBasket: sinon.spy(),
        });
        orderGuard.isPaidAmount = realOrderGuard(ckoHelper).isPaidAmount;
        load();
    });

    ['HandleReturn', 'HandleFail'].forEach(function(name) {
        it(name + ' does not fail another shopper\'s order nor restore its basket', function() {
            routes[name](request('attacker'), {}, function() {});

            assert.isFalse(orderGuard.failOrder.called);
            assert.isFalse(ckoHelper.checkAndRestoreBasket.called);
            assert.isTrue(paymentHelper.getFailurePageRedirect.calledOnce);
        });

        it(name + ' does not show another shopper\'s confirmation page', function() {
            orderGuard.isPlaced.returns(true);

            routes[name](request('attacker'), {}, function() {});

            assert.isFalse(paymentHelper.getConfirmationPageRedirect.called);
            assert.isTrue(paymentHelper.getUnverifiedPageRedirect.calledOnce);
        });
    });

    it('fails the shopper\'s own declined order and restores the basket, on the gateway\'s redirect', function() {
        routes.HandleFail({ querystring: { 'cko-session-id': SESSION_ID, ref: 'ORDER-1', rt: 'rt-ORDER-1' }, currentCustomer: { raw: { ID: 'victim' } } }, {}, function() {});

        assert.isTrue(orderGuard.failOrder.calledOnce);
        assert.isTrue(ckoHelper.checkAndRestoreBasket.calledOnce);
    });

    // Finding 9: a cross-site GET carrying only the (guessable) order number
    it('never fails an order on a request carrying only its reference', function() {
        routes.HandleFail(request('victim'), {}, function() {});

        assert.isFalse(orderGuard.failOrder.called);
        assert.isFalse(ckoHelper.checkAndRestoreBasket.called);
        assert.isTrue(paymentHelper.getFailurePageRedirect.calledOnce);
    });

    it('places another shopper\'s paid order without showing its confirmation', function() {
        payment.status = 'Captured';

        routes.HandleReturn(request('attacker'), {}, function() {});

        assert.isTrue(orderGuard.placeOrder.calledOnce);
        assert.isFalse(paymentHelper.getConfirmationPageRedirect.called);
        assert.isTrue(paymentHelper.getUnverifiedPageRedirect.calledOnce);
    });

    it('confirms the shopper\'s own paid order', function() {
        payment.status = 'Captured';

        routes.HandleReturn(request('victim'), {}, function() {});

        assert.isTrue(paymentHelper.getConfirmationPageRedirect.calledOnce);
    });

    it('places a Tamara or Alipay+ order whose payment is authorized, unless it is not approved', function() {
        payment.status = 'Authorized';
        payment.approved = false;
        ckoHelper.redirectPaymentSuccess = function() { throw new Error('not used for these methods'); };
        order.getPaymentInstruments = function(method) { return method === constants.CKO_TAMARA_PAYMENTINSTRUMENT ? [{}] : []; };

        routes.HandleReturn(request('victim'), {}, function() {});
        assert.isFalse(orderGuard.placeOrder.called);

        payment.approved = true;
        routes.HandleReturn(request('victim'), {}, function() {});
        assert.isTrue(orderGuard.placeOrder.calledOnce);
    });

    describe('a bank payment still pending when the shopper is back', function() {
        var back = function(route, customer, withSession) {
            var querystring = { ref: 'ORDER-1', rt: 'rt-ORDER-1' };

            if (withSession !== false) {
                querystring['cko-session-id'] = SESSION_ID;
            }
            routes[route]({ querystring: querystring, currentCustomer: { raw: { ID: customer || 'victim' } } }, {}, function() {});
        };

        beforeEach(function() {
            payment.status = 'Pending';
            payment.approved = false;
            order.getPaymentInstruments = function(method) { return !method || method === 'CHECKOUTCOM_APM' ? [{ getPaymentMethod: function() { return 'CHECKOUTCOM_APM'; } }] : []; };
        });

        it('places the order, waiting for its payment, on the success URL', function() {
            back('HandleReturn');

            assert.isTrue(orderGuard.placeOrder.calledOnce);
            assert.isTrue(orderGuard.placeOrder.firstCall.args[2].awaitingPayment);
            assert.isTrue(paymentHelper.getConfirmationPageRedirect.calledOnce);
            assert.isFalse(orderGuard.failOrder.called);
        });

        it('fails the order on the failure URL', function() {
            back('HandleFail');

            assert.isFalse(orderGuard.placeOrder.called);
            assert.isTrue(orderGuard.failOrder.calledOnce);
        });

        it('places nothing without a cko-session-id, for another amount, or once declined', function() {
            back('HandleReturn', 'victim', false);
            payment.amount = 100;
            back('HandleReturn');
            payment.amount = 4500;
            payment.status = 'Declined';
            back('HandleReturn');

            assert.isFalse(orderGuard.placeOrder.called);
        });

        it('places nothing for a card payment', function() {
            order.getPaymentInstruments = function(method) { return method ? [] : [{ getPaymentMethod: function() { return 'CREDIT_CARD'; } }]; };
            back('HandleReturn');

            assert.isFalse(orderGuard.placeOrder.called);
        });
    });

    it('does not place an order for a payment of another amount or currency', function() {
        payment.status = 'Captured';
        payment.amount = 100;

        routes.HandleReturn(request('victim'), {}, function() {});

        assert.isFalse(orderGuard.placeOrder.called);
        assert.isTrue(paymentHelper.getFailurePageRedirect.calledOnce);
        assert.isTrue(orderGuard.reversePayment.calledOnce);

        load();
        payment.amount = 4500;
        payment.currency = 'GBP';
        routes.HandleReturn(request('victim'), {}, function() {});

        assert.isFalse(orderGuard.placeOrder.called);
    });

    it('accepts the Checkout.com instrument\'s amount when a gift certificate paid the rest', function() {
        payment.status = 'Captured';
        payment.amount = 2000;
        order.getPaymentInstruments = function() {
            return [
                { getPaymentMethod: function() { return 'GIFT_CERTIFICATE'; }, getPaymentTransaction: function() { return { getAmount: function() { return { isAvailable: function() { return true; }, getValue: function() { return 25; } }; } }; } },
                { getPaymentMethod: function() { return 'CHECKOUTCOM_APM'; }, getPaymentTransaction: function() { return { getAmount: function() { return { isAvailable: function() { return true; }, getValue: function() { return 20; } }; } }; } },
            ];
        };

        routes.HandleReturn(request('victim'), {}, function() {});

        assert.isTrue(orderGuard.placeOrder.calledOnce);
    });
});

describe('CKOMain redirect: a placement failure never reverses a payment a concurrent request may place with', function() {
    var routes;
    var orderGuard;
    var paymentHelper;
    var ckoHelper;
    var order;

    beforeEach(function() {
        routes = {};
        order = {
            getOrderNo: function() { return 'ORDER-1'; },
            getCurrencyCode: function() { return 'EUR'; },
            getCustomer: function() { return { getID: function() { return 'shopper'; } }; },
            getPaymentInstruments: function() { return []; },
        };
        orderGuard = {
            findPayments: function() { return { ok: true, payments: [{ id: 'pay_1' }] }; },
            isPlaced: function() { return false; },
            isOpen: function() { return true; },
            isFailed: function() { return false; },
            isLive: function() { return true; },
            isPaidAmount: function() { return true; },
            reload: function(o) { return o; },
            // Still open after the failed placement: a write conflict, not a real failure
            placeOrder: function() { return { error: true, closed: false, order: order }; },
            failOrder: sinon.stub().returns(false),
            failAndRelease: sinon.stub().returns(false),
            reversePayment: sinon.spy(),
            recordedPaymentIds: function() { return []; },
        };
        paymentHelper = {
            getConfirmationPageRedirect: sinon.spy(),
            getFailurePageRedirect: sinon.spy(),
            getUnverifiedPageRedirect: sinon.spy(),
        };
        ckoHelper = withSiteMarker({
            getValue: function() { return 'sandbox'; },
            gatewayClientRequest: function() { return { id: 'pay_1', reference: 'ORDER-1', status: 'Authorized', amount: 4500, currency: 'EUR' }; },
            redirectPaymentSuccess: function() { return true; },
            checkAndRestoreBasket: sinon.spy(),
        });

        var route = function(name) {
            routes[name] = arguments[arguments.length - 1];
        };

        proxyquire(CARTRIDGE + '/controllers/CKOMain', {
            server: { get: route, post: route, use: route, middleware: { https: function() {} }, exports: function() { return {}; } },
            'dw/order/OrderMgr': { getOrder: function() { return order; } },
            'dw/order/BasketMgr': {},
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
            '*/cartridge/scripts/helpers/ckoHelper': ckoHelper,
            '*/cartridge/scripts/helpers/paymentHelper': paymentHelper,
            '*/cartridge/scripts/helpers/orderGuard': orderGuard,
            '*/cartridge/config/ckoApmFilterConfig': {},
            '*/cartridge/config/ckoMadaConfig': {},
            '*/cartridge/config/constants': constants,
        });
    });

    it('the shopper\'s own order: failed first, and nothing reversed when a concurrent request placed it', function() {
        routes.HandleReturn({ querystring: { 'cko-session-id': SESSION_ID, ref: 'ORDER-1', rt: 'rt-ORDER-1' }, currentCustomer: { raw: { ID: 'shopper' } } }, {}, function() {});

        assert.isTrue(orderGuard.failAndRelease.calledOnce);
        assert.isFalse(orderGuard.reversePayment.called);
        assert.isFalse(ckoHelper.checkAndRestoreBasket.called);
        assert.isTrue(paymentHelper.getFailurePageRedirect.calledOnce);
    });

    it('another shopper\'s request (no session cookie) neither fails the order nor reverses its payment', function() {
        routes.HandleReturn({ querystring: { 'cko-session-id': SESSION_ID, ref: 'ORDER-1', rt: 'rt-ORDER-1' }, currentCustomer: { raw: { ID: 'someone-else' } } }, {}, function() {});

        assert.isFalse(orderGuard.failAndRelease.called);
        assert.isFalse(orderGuard.failOrder.called);
        assert.isFalse(orderGuard.reversePayment.called);
    });
});

describe('ckoHelper.redirectPaymentSuccess', function() {
    var ckoHelper = proxyquire(CARTRIDGE + '/scripts/helpers/ckoHelper', {
        'dw/system/Transaction': {},
        'dw/order/OrderMgr': {},
        'dw/order/BasketMgr': {},
        'dw/system/Logger': { getLogger: function() { return { info: function() {}, warn: function() {}, error: function() {}, debug: function() {} }; } },
        'dw/object/SystemObjectMgr': {},
        'dw/web/Resource': { msg: function(key) { return key; } },
        'dw/system/Site': { getCurrent: function() { return { getCustomPreferenceValue: function() { return null; } }; } },
        'dw/util/Locale': {},
        'dw/crypto/Mac': function() {},
        'dw/crypto/Encoding': {},
        '*/cartridge/config/ckoCurrencyConfig': {},
        '*/cartridge/config/ckoMadaConfig': {},
        '*/cartridge/config/constants': constants,
        '*/cartridge/scripts/cart/cartHelpers': {},
        '*/cartridge/scripts/helpers/sensitiveDataHelper.js': {},
        '*/cartridge/scripts/services/ckoPayments': {},
    });

    it('counts Tabby and Bancontact as paid only once authorized or captured', function() {
        ['tabby', 'bancontact'].forEach(function(type) {
            assert.isTrue(ckoHelper.redirectPaymentSuccess({ source: { type: type }, status: 'Authorized' }));
            assert.isTrue(ckoHelper.redirectPaymentSuccess({ source: { type: type }, status: 'Captured' }));
            assert.isFalse(ckoHelper.redirectPaymentSuccess({ source: { type: type }, status: 'Declined' }));
            assert.isFalse(ckoHelper.redirectPaymentSuccess({ source: { type: type }, status: 'Pending' }));
            assert.isFalse(ckoHelper.redirectPaymentSuccess({ source: { type: type }, status: 'Expired' }));
        });
    });

    it('counts a paid payment whose actions are not listed (iDEAL, EPS, P24), never one not paid', function() {
        ['ideal', 'eps', 'p24', 'knet'].forEach(function(type) {
            assert.isTrue(ckoHelper.redirectPaymentSuccess({ source: { type: type }, status: 'Captured', approved: true }), type);
            ['Pending', 'Declined', 'Voided', 'Refunded', 'Expired', 'Canceled'].forEach(function(status) {
                assert.isFalse(ckoHelper.redirectPaymentSuccess({ source: { type: type }, status: status }), type + ' ' + status);
            });
            assert.isFalse(ckoHelper.redirectPaymentSuccess({ source: { type: type }, status: 'Captured', approved: false }), type + ' not approved');
        });
    });

    it('counts a pending voucher that is not approved yet, but not an Alipay payment', function() {
        ['oxxo', 'boleto', 'multibanco'].forEach(function(type) {
            assert.isTrue(ckoHelper.redirectPaymentSuccess({ source: { type: type }, status: 'Pending', approved: false }), type);
        });
        assert.isTrue(ckoHelper.redirectPaymentSuccess({ source: { type: 'alipay' }, status: 'Pending' }));
        assert.isFalse(ckoHelper.redirectPaymentSuccess({ source: { type: 'alipay' }, status: 'Pending', approved: false }));
    });

    it('counts a pending voucher as a success, never a declined or expired one', function() {
        assert.isTrue(ckoHelper.redirectPaymentSuccess({ source: { type: 'oxxo' }, status: 'Pending' }));
        assert.isFalse(ckoHelper.redirectPaymentSuccess({ source: { type: 'boleto' }, status: 'Expired' }));
        assert.isFalse(ckoHelper.redirectPaymentSuccess({ source: { type: 'alipay' }, status: 'Declined' }));
    });
});
