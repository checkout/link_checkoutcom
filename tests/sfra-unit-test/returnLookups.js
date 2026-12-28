'use strict';

/**
 * The return routes (CKOMain and CKOFlow HandleReturn / HandleFail) are open to
 * anyone. Only a return URL this site issued for an order (its signed ref) with
 * a well-formed payment id is looked up, on a verification service of its own:
 * made-up ids from anonymous requests never reach Checkout.com, and can never
 * open the circuit breaker of the service that settles orders and webhooks.
 */

var assert = require('chai').assert;
var sinon = require('sinon');
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();
var withSiteMarker = require('../support/siteMarker').withSiteMarker;

var CARTRIDGE = '../../Cartridges/int_checkoutcom_sfra/cartridge';
var constants = require(CARTRIDGE + '/config/constants');
var flowConfig = require(CARTRIDGE + '/config/ckoFlowConfig');

var SESSION_ID = 'sid_y3oqhf46pyzuxjbcn2giaqnb44';
var PAYMENT_ID = 'pay_y3oqhf46pyzuxjbcn2giaqnb44';
var log = { getLogger: function() { return { info: function() {}, warn: function() {}, error: function() {}, debug: function() {} }; } };

describe('Return lookups: ckoHelper', function() {
    var mac = sinon.spy(function(algorithm) {
        return { digest: function(data, key) { return 'h(' + algorithm + ',' + data + ',' + key + ')'; } };
    });

    mac.HMAC_SHA_256 = 'HmacSHA256';

    var verifyCharges = { sandbox: sinon.spy(function(serviceId) { return { id: serviceId }; }) };
    var ckoHelper = proxyquire(CARTRIDGE + '/scripts/helpers/ckoHelper', {
        'dw/system/Transaction': {},
        'dw/order/OrderMgr': {},
        'dw/order/BasketMgr': {},
        'dw/system/Logger': log,
        'dw/object/SystemObjectMgr': {},
        'dw/web/Resource': { msg: function(key) { return key; } },
        'dw/system/Site': { getCurrent: function() { return { getID: function() { return 'SiteA'; }, getCustomPreferenceValue: function(name) { return name === 'ckoMode' ? 'sandbox' : 'Bearer sk_sbox_key'; } }; } },
        'dw/util/Locale': {},
        'dw/crypto/Mac': mac,
        'dw/crypto/Encoding': { toHex: function(value) { return 'hex:' + value; } },
        'dw/web/URLUtils': { https: function() { return { toString: function() { return [].slice.call(arguments).join('|'); } }; } },
        '*/cartridge/config/ckoCurrencyConfig': {},
        '*/cartridge/config/constants': constants,
        '*/cartridge/scripts/helpers/sensitiveDataHelper.js': {},
        '*/cartridge/scripts/services/verifyCharges': verifyCharges,
    });

    it('accepts only well-formed payment, 3DS session and Flow payment session ids', function() {
        assert.isTrue(ckoHelper.isGatewayId(PAYMENT_ID));
        assert.isTrue(ckoHelper.isGatewayId(SESSION_ID));
        assert.isTrue(ckoHelper.isGatewayId('ps_2aOig7knIeGNYPlyuxUEPQyOmxN'));
        ['', 'pay_1', 'pay_../../customers/cus_1xxxxxxxxxxxxxxxxxxxx', 'src_y3oqhf46pyzuxjbcn2giaqnb44', PAYMENT_ID + '?x=1', null, 12].forEach(function(value) {
            assert.isFalse(ckoHelper.isGatewayId(value), String(value));
        });
    });

    it('signs the order number with the site, and refuses the token of another order', function() {
        var token = ckoHelper.getReturnToken('00001');

        assert.include(token, 'cko-return|SiteA|00001');
        assert.isTrue(ckoHelper.isReturnToken('00001', token));
        assert.isFalse(ckoHelper.isReturnToken('00002', token));
        assert.isFalse(ckoHelper.isReturnToken('00001', ''));
        assert.isFalse(ckoHelper.isReturnToken(null, token));
    });

    it('runs the lookups of the return routes on a service of their own', function() {
        var service = ckoHelper.getService('cko.verify.returns.sandbox.service');

        assert.equal(service.id, 'cko.verify.returns.sandbox.service');
        assert.isTrue(verifyCharges.sandbox.calledWith('cko.verify.returns.sandbox.service'));
    });
});

describe('Return lookups: CKOMain HandleReturn / HandleFail', function() {
    var routes;
    var gateway;
    var orderGuard;
    var paymentHelper;
    var order;
    var reference;
    var ckoHelperFake;

    beforeEach(function() {
        routes = {};
        reference = '00001';
        order = {
            getOrderNo: function() { return '00001'; },
            getCustomer: function() { return { getID: function() { return 'shopper'; } }; },
            getPaymentInstruments: function() { return []; },
            getPaymentStatus: function() { return { getValue: function() { return 0; } }; },
            setPaymentStatus: function() {},
            setConfirmationStatus: function() {},
        };
        gateway = sinon.spy(function() {
            return { id: PAYMENT_ID, reference: reference, status: 'Authorized', amount: 4500, currency: 'EUR' };
        });
        orderGuard = {
            findPayments: sinon.spy(function() { return { ok: true, payments: [{ id: PAYMENT_ID }] }; }),
            isPlaced: function() { return false; },
            isOpen: function() { return true; },
            isFailed: function() { return false; },
            isLive: function() { return true; },
            isPaidAmount: function() { return true; },
            reload: function(o) { return o; },
            placeOrder: sinon.spy(function() { return { error: false, order: order }; }),
            failOrder: sinon.spy(),
            failAndRelease: sinon.spy(),
            reversePayment: sinon.spy(),
            recordedPaymentIds: function() { return []; },
            confirmationStatusFor: function() { return 2; },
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
            '*/cartridge/scripts/helpers/ckoHelper': ckoHelperFake = withSiteMarker({
                getValue: function() { return 'sandbox'; },
                gatewayClientRequest: gateway,
                redirectPaymentSuccess: function() { return true; },
                checkAndRestoreBasket: function() {},
            }),
            '*/cartridge/scripts/helpers/paymentHelper': paymentHelper,
            '*/cartridge/scripts/helpers/orderGuard': orderGuard,
            '*/cartridge/config/ckoApmFilterConfig': {},
            '*/cartridge/config/ckoMadaConfig': {},
            '*/cartridge/config/constants': constants,
        });
    });

    /**
     * @param {Object} querystring The query string
     * @returns {Object} The request
     */
    function request(querystring) {
        return { querystring: querystring, currentCustomer: { raw: { ID: 'shopper' } } };
    }

    ['HandleReturn', 'HandleFail'].forEach(function(name) {
        it(name + ': an anonymous request with made-up ids reaches no Checkout.com service', function() {
            [
                { 'cko-session-id': SESSION_ID },
                { 'cko-session-id': SESSION_ID, ref: '00001' },
                { 'cko-session-id': SESSION_ID, ref: '00001', rt: 'rt-00002' },
                { reference: '00001' },
                { reference: '00001', ref: '00001', rt: 'forged' },
            ].forEach(function(querystring) {
                routes[name](request(querystring), {}, function() {});
            });

            assert.isFalse(gateway.called);
            assert.isFalse(orderGuard.findPayments.called);
            assert.isFalse(orderGuard.placeOrder.called);
            assert.isFalse(orderGuard.failOrder.called);
            assert.equal(paymentHelper.getFailurePageRedirect.callCount, 5);
            assert.isFalse(paymentHelper.getUnverifiedPageRedirect.called);
        });

        it(name + ': a malformed session id on a signed URL is never sent', function() {
            routes[name](request({ 'cko-session-id': 'sid_../../customers', ref: '00001', rt: 'rt-00001' }), {}, function() {});

            assert.isFalse(gateway.called);
        });
    });

    it('a signed return URL is looked up on the return routes\' own service', function() {
        routes.HandleReturn(request({ 'cko-session-id': SESSION_ID, ref: '00001', rt: 'rt-00001' }), {}, function() {});

        assert.equal(gateway.firstCall.args[0], 'cko.verify.returns.sandbox.service');
        assert.isTrue(orderGuard.placeOrder.calledOnce);
    });

    it('a signed URL with only the reference finds the payments on the return routes\' own service', function() {
        routes.HandleReturn(request({ ref: '00001', rt: 'rt-00001' }), {}, function() {});

        assert.equal(orderGuard.findPayments.firstCall.args[1], 'cko.verify.returns.sandbox.service');
        assert.isTrue(orderGuard.placeOrder.calledOnce);
    });

    it('a payment context return (Tabby) is looked up only for the order this session tied it to', function() {
        routes.HandleReturn(request({ 'cko-session-id': SESSION_ID, ctx: 'ctx-1' }), {}, function() {});
        assert.isFalse(gateway.called);

        ckoHelperFake.contextOrderNo = '00001';
        routes.HandleReturn(request({ 'cko-session-id': SESSION_ID, ctx: 'ctx-other' }), {}, function() {});
        assert.isFalse(gateway.called);

        routes.HandleReturn(request({ 'cko-session-id': SESSION_ID, ctx: 'ctx-1' }), {}, function() {});
        assert.isTrue(gateway.calledOnce);
        assert.isTrue(orderGuard.placeOrder.calledOnce);
    });

    it('a payment of another order presented on an order\'s signed URL is ignored', function() {
        reference = '00009';
        routes.HandleReturn(request({ 'cko-session-id': SESSION_ID, ref: '00001', rt: 'rt-00001' }), {}, function() {});

        assert.isFalse(orderGuard.placeOrder.called);
    });
});

describe('Return lookups: CKOFlow HandleReturn / HandleFail', function() {
    var routes;
    var flowHelper;
    var flowPaymentHelper;
    var paymentHelper;

    beforeEach(function() {
        routes = {};
        flowHelper = {
            isCardDisplay: function() { return false; },
            noteSurchargeMismatch: function() {},
            isEnabled: function() { return true; },
            getPaymentDetails: sinon.spy(function() { return null; }),
        };
        flowPaymentHelper = {
            resolveReturnOrder: sinon.spy(function() { return { order: null, payment: null }; }),
            getSessionOrder: function() { return { getOrderNo: function() { return '00001'; } }; },
            isCancelToken: function() { return false; },
            releaseOrder: sinon.spy(function() { return { status: 'failed' }; }),
            getPlacedFlowOrder: function() { return null; },
            releaseLatePayment: function() { return false; },
            clearSession: function() {},
        };
        paymentHelper = {
            getFailurePageRedirect: sinon.spy(),
            getUnverifiedPageRedirect: sinon.spy(),
            getPaymentPageRedirect: sinon.spy(),
            getConfirmationPageRedirect: sinon.spy(),
        };

        var route = function(name) {
            routes[name] = arguments[arguments.length - 1];
        };

        proxyquire(CARTRIDGE + '/controllers/CKOFlow', {
            server: { get: route, post: route, middleware: { https: function() {} }, exports: function() { return {}; } },
            'dw/web/CSRFProtection': {},
            'dw/system/Logger': log,
            'dw/web/Resource': { msg: function(key) { return key; } },
            'dw/web/URLUtils': { https: function() { return ''; }, url: function() { return ''; } },
            '*/cartridge/scripts/middleware/csrf': {},
            '*/cartridge/scripts/helpers/ckoHelper': withSiteMarker({}),
            '*/cartridge/scripts/helpers/paymentHelper': paymentHelper,
            'dw/order/BasketMgr': {},
            '*/cartridge/scripts/helpers/flowHelper': flowHelper,
            '*/cartridge/scripts/helpers/flowPaymentHelper': flowPaymentHelper,
        });

        global.session = { privacy: { ckoFlowOrderNo: '00001' } };
    });

    afterEach(function() {
        delete global.session;
    });

    it('HandleReturn: made-up or unsigned ids are never looked up', function() {
        [
            { 'cko-payment-id': PAYMENT_ID },
            { 'cko-payment-id': PAYMENT_ID, ref: '00001', rt: 'forged' },
            { 'cko-payment-id': 'pay_1', ref: '00001', rt: 'rt-00001' },
        ].forEach(function(querystring) {
            routes.HandleReturn({ querystring: querystring }, {}, function() {});
        });

        assert.isFalse(flowPaymentHelper.resolveReturnOrder.called);
        assert.equal(paymentHelper.getFailurePageRedirect.callCount, 3);
        assert.isFalse(paymentHelper.getUnverifiedPageRedirect.called);
    });

    it('HandleReturn: a signed URL is looked up for its own order', function() {
        routes.HandleReturn({ querystring: { 'cko-payment-id': PAYMENT_ID, ref: '00001', rt: 'rt-00001' } }, {}, function() {});

        assert.isTrue(flowPaymentHelper.resolveReturnOrder.calledWith(PAYMENT_ID, '00001'));
    });

    describe('an order of another shopper', function() {
        var order;

        beforeEach(function() {
            order = {
                getOrderNo: function() { return '00001'; },
                getCustomer: function() { return { getID: function() { return 'owner'; } }; },
            };
            flowPaymentHelper.resolveReturnOrder = function() { return { order: order, payment: { id: PAYMENT_ID, reference: '00001' } }; };
            flowPaymentHelper.sendConfirmationEmail = sinon.spy();
            flowPaymentHelper.clearSession = sinon.spy();
            global.session = { privacy: { ckoFlowOrderNo: '00077' } };
        });

        function open(customerId) {
            routes.HandleReturn({
                querystring: { 'cko-payment-id': PAYMENT_ID, ref: '00001', rt: 'rt-00001' },
                currentCustomer: { raw: { ID: customerId } },
                locale: { id: 'en_US' },
                session: { privacyCache: { set: function() {} } },
            }, {}, function() {});
        }

        it('is placed by its payment, but this request is not shown its confirmation (nor its token)', function() {
            flowPaymentHelper.completeOrder = sinon.spy(function() { return { error: false, order: order }; });
            open('requester');

            assert.deepEqual(flowPaymentHelper.completeOrder.firstCall.args[3], { owned: false });
            assert.isFalse(paymentHelper.getConfirmationPageRedirect.called);
            assert.isTrue(paymentHelper.getUnverifiedPageRedirect.calledOnce);
            assert.isTrue(flowPaymentHelper.sendConfirmationEmail.calledOnce);
            assert.isFalse(flowPaymentHelper.clearSession.called);
        });

        it('is confirmed for its own customer', function() {
            flowPaymentHelper.completeOrder = sinon.spy(function() { return { error: false, order: order }; });
            open('owner');

            assert.deepEqual(flowPaymentHelper.completeOrder.firstCall.args[3], { owned: true });
            assert.isTrue(paymentHelper.getConfirmationPageRedirect.calledOnce);
        });
    });

    it('HandleFail: without a cancel token, an unsigned payment id is not looked up and the order is kept', function() {
        routes.HandleFail({ querystring: { ref: '00001', 'cko-payment-id': PAYMENT_ID } }, {}, function() {});

        assert.isFalse(flowHelper.getPaymentDetails.called);
        assert.isFalse(flowPaymentHelper.releaseOrder.called);
        assert.isTrue(paymentHelper.getPaymentPageRedirect.calledOnce);
    });

    it('HandleFail: the gateway\'s signed failure URL is looked up on the return routes\' own service', function() {
        routes.HandleFail({ querystring: { ref: '00001', rt: 'rt-00001', 'cko-payment-id': PAYMENT_ID } }, {}, function() {});

        assert.isTrue(flowHelper.getPaymentDetails.calledWith(PAYMENT_ID, { returnRoute: true }));
        assert.equal(flowConfig.RETURN_VERIFY_SERVICE_PREFIX, 'cko.verify.returns.');
    });
});
