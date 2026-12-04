'use strict';

/**
 * Apple Pay (platform payment sheet): the same gates as PlaceOrder apply before
 * anything is sent to Checkout.com, and the cartridge places the order itself,
 * only on the payment recorded on it, read back from Checkout.com.
 */

var assert = require('chai').assert;
var sinon = require('sinon');
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();
var withSiteMarker = require('../support/siteMarker').withSiteMarker;

var CARTRIDGE = '../../Cartridges/int_checkoutcom_sfra/cartridge';
var constants = require(CARTRIDGE + '/config/constants');
var log = { getLogger: function() { return { info: function() {}, warn: function() {}, error: function() {}, debug: function() {} }; } };

/**
 * @param {boolean} ok Whether the status is OK
 */
function Status(ok) {
    this.status = ok;
    this.isError = function() { return this.status === Status.ERROR; };
}
Status.OK = 0;
Status.ERROR = 1;

describe('Apple Pay: authorizeOrderPayment', function() {
    var hook;
    var applePayHelper;
    var orderGuard;
    var preferences;
    var order;
    var instrument;
    var event;

    beforeEach(function() {
        preferences = { ckoApplePayEnabled: true };
        instrument = { paymentTransaction: { setTransactionID: sinon.spy(), setPaymentProcessor: sinon.spy() } };
        order = {
            orderNo: '00001',
            orderToken: 'tok',
            custom: {},
            removeAllPaymentInstruments: sinon.spy(),
            createPaymentInstrument: sinon.spy(function() { return instrument; }),
            getTotalGrossPrice: function() { return 45; },
        };
        event = { payment: { token: { paymentData: { data: 'x' } } } };
        applePayHelper = { handleRequest: sinon.spy(function() { return { error: false, transactionID: 'pay_1' }; }) };
        orderGuard = {
            screenOrder: sinon.spy(function() { return { status: 'success' }; }),
            failAndRelease: sinon.spy(),
        };
        global.session = { privacy: {} };

        hook = proxyquire(CARTRIDGE + '/scripts/hooks/payment/processor/CHECKOUTCOM_APPLE_PAY', {
            'dw/system/Status': Status,
            'dw/system/Transaction': { wrap: function(fn) { return fn(); } },
            'dw/system/Logger': log,
            'dw/order/PaymentMgr': { getPaymentMethod: function() { return { getPaymentProcessor: function() { return 'processor'; } }; } },
            '*/cartridge/scripts/helpers/applePayHelper': applePayHelper,
            '*/cartridge/scripts/helpers/orderGuard': orderGuard,
            '*/cartridge/scripts/helpers/ckoHelper': {
                getValue: function(name) { return preferences[name]; },
                getNasEnabled: function() { return 'NAS'; },
            },
        });
    });

    afterEach(function() {
        delete global.session;
    });

    it('authorizes and records the payment id, without relying on event.isTrusted', function() {
        var status = hook.authorizeOrderPayment(order, event);

        assert.equal(status.status, Status.OK);
        assert.isTrue(orderGuard.screenOrder.calledBefore(applePayHelper.handleRequest));
        assert.isTrue(instrument.paymentTransaction.setTransactionID.calledWith('pay_1'));
        assert.isTrue(instrument.paymentTransaction.setPaymentProcessor.calledWith('processor'));
    });

    it('creates no payment when Apple Pay is disabled', function() {
        preferences.ckoApplePayEnabled = false;

        assert.equal(hook.authorizeOrderPayment(order, event).status, Status.ERROR);
        assert.isFalse(applePayHelper.handleRequest.called);
    });

    it('creates no payment for a session blocked by fraud detection', function() {
        global.session.privacy.fraudDetectionStatus = true;

        assert.equal(hook.authorizeOrderPayment(order, event).status, Status.ERROR);
        assert.isFalse(orderGuard.screenOrder.called);
        assert.isFalse(applePayHelper.handleRequest.called);
    });

    it('creates no payment when the fraud hook fails the order', function() {
        orderGuard.screenOrder = sinon.spy(function() { return { status: 'fail' }; });

        assert.equal(hook.authorizeOrderPayment(order, event).status, Status.ERROR);
        assert.isFalse(applePayHelper.handleRequest.called);
    });

    it('a failed payment fails the order, then releases whatever it holds', function() {
        applePayHelper.handleRequest = sinon.spy(function() { return { error: true }; });

        assert.equal(hook.authorizeOrderPayment(order, event).status, Status.ERROR);
        assert.isTrue(orderGuard.failAndRelease.calledWith(order));
        assert.isFalse(order.createPaymentInstrument.called);
    });
});

describe('Apple Pay: CKOMain-ApplePayConfirm', function() {
    var routes;
    var order;
    var payment;
    var orderGuard;
    var paymentHelper;
    var status;

    beforeEach(function() {
        routes = {};
        status = 'open';
        payment = { id: 'pay_1', reference: '00001', status: 'Authorized', amount: 4500, currency: 'EUR' };
        order = {
            orderNo: '00001',
            orderToken: 'tok',
            PAYMENT_STATUS_PAID: 2,
            getOrderNo: function() { return '00001'; },
            getCustomer: function() { return { getID: function() { return 'shopper'; } }; },
            getCustomerEmail: function() { return null; },
            setPaymentStatus: sinon.spy(),
            getPaymentInstruments: function(method) {
                var list = !method || method === 'CHECKOUTCOM_APPLE_PAY' ? [{ paymentTransaction: { transactionID: 'pay_1' } }] : [];

                return { toArray: function() { return list; } };
            },
        };
        orderGuard = {
            isPlaced: function() { return status === 'placed'; },
            isOpen: function() { return status === 'open'; },
            readPayment: sinon.spy(function() { return payment; }),
            isPaymentFor: function(o, p) { return p.amount === 4500; },
            placeOrder: sinon.spy(function() { return { error: false, order: order }; }),
            failAndRelease: sinon.spy(function() { return true; }),
        };
        paymentHelper = {
            getConfirmationPageRedirect: sinon.spy(),
            getFailurePageRedirect: sinon.spy(),
            getUnverifiedPageRedirect: sinon.spy(),
        };

        var route = function(name) {
            routes[name] = arguments[arguments.length - 1];
        };

        proxyquire(CARTRIDGE + '/controllers/CKOMain', {
            server: { get: route, post: route, use: route, middleware: { https: function() {} }, exports: function() { return {}; } },
            'dw/order/OrderMgr': { getOrder: function() { return order; } },
            'dw/order/BasketMgr': {},
            'dw/web/Resource': { msg: function(key) { return key; } },
            'dw/system/Transaction': { wrap: function(fn) { return fn(); } },
            'dw/system/Logger': log,
            'dw/util/Locale': {},
            'dw/web/URLUtils': { url: function() { return ''; } },
            '*/cartridge/scripts/cart/cartHelpers': {},
            '*/cartridge/scripts/helpers/basketCalculationHelpers': {},
            '*/cartridge/models/cart': function() {},
            '*/cartridge/scripts/helpers/eventsHelper': {},
            '*/cartridge/scripts/middleware/csrf': {},
            '*/cartridge/scripts/helpers/ckoHelper': withSiteMarker({ getValue: function() { return 'sandbox'; }, checkAndRestoreBasket: sinon.spy() }),
            '*/cartridge/scripts/helpers/paymentHelper': paymentHelper,
            '*/cartridge/scripts/helpers/orderGuard': orderGuard,
            '*/cartridge/config/ckoApmFilterConfig': {},
            '*/cartridge/config/ckoMadaConfig': {},
            '*/cartridge/config/constants': constants,
        });
    });

    /**
     * @param {string} customerId The session customer
     * @param {string} [token] The order token
     * @returns {Object} The request
     */
    function request(customerId, token) {
        return { querystring: { ID: '00001', token: token || 'tok' }, currentCustomer: { raw: { ID: customerId } }, locale: { id: 'en_US' } };
    }

    it('places the shopper\'s order once its payment, read back, pays it', function() {
        routes.ApplePayConfirm(request('shopper'), {}, function() {});

        assert.isTrue(orderGuard.readPayment.calledWith('pay_1'));
        assert.isTrue(orderGuard.placeOrder.calledOnce);
        assert.isTrue(paymentHelper.getConfirmationPageRedirect.calledOnce);
    });

    it('places nothing for another shopper or a wrong token', function() {
        routes.ApplePayConfirm(request('someone-else'), {}, function() {});
        routes.ApplePayConfirm(request('shopper', 'forged'), {}, function() {});

        assert.isFalse(orderGuard.readPayment.called);
        assert.isFalse(orderGuard.placeOrder.called);
        assert.equal(paymentHelper.getFailurePageRedirect.callCount, 2);
    });

    it('a payment that does not pay the order fails it and releases the payment', function() {
        payment.amount = 100;
        routes.ApplePayConfirm(request('shopper'), {}, function() {});

        assert.isFalse(orderGuard.placeOrder.called);
        assert.isTrue(orderGuard.failAndRelease.calledWith(order, payment));
    });

    it('keeps the order when the payment cannot be read back', function() {
        orderGuard.readPayment = sinon.spy(function() { return null; });
        routes.ApplePayConfirm(request('shopper'), {}, function() {});

        assert.isFalse(orderGuard.placeOrder.called);
        assert.isFalse(orderGuard.failAndRelease.called);
        assert.isTrue(paymentHelper.getUnverifiedPageRedirect.calledOnce);
    });

    it('an order already placed shows its confirmation without placing again', function() {
        status = 'placed';
        routes.ApplePayConfirm(request('shopper'), {}, function() {});

        assert.isFalse(orderGuard.placeOrder.called);
        assert.isTrue(paymentHelper.getConfirmationPageRedirect.calledOnce);
    });
});
