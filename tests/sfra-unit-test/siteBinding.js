'use strict';

/**
 * Several sites can share a Checkout.com account, and order numbers are only
 * unique per site. A payment (or webhook) marked with another site is never
 * applied, reversed or counted here; one without the marker (created before
 * it was added) is handled as before. The amount a payment must pay is fixed
 * by the order, never by an instrument amount a gateway event wrote.
 */

var assert = require('chai').assert;
var sinon = require('sinon');
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();
var withSiteMarker = require('../support/siteMarker').withSiteMarker;

var CARTRIDGE = '../../Cartridges/int_checkoutcom_sfra/cartridge';
var constants = require(CARTRIDGE + '/config/constants');

var log = { getLogger: function() { return { info: function() {}, warn: function() {}, error: function() {}, debug: function() {} }; } };

/**
 * @param {Object} ckoHelper The ckoHelper fake
 * @returns {Object} The real orderGuard
 */
function loadOrderGuard(ckoHelper) {
    return proxyquire(CARTRIDGE + '/scripts/helpers/orderGuard', {
        'dw/system/Logger': log,
        'dw/order/Order': {},
        'dw/order/OrderMgr': { getOrder: function() { return null; } },
        'dw/object/CustomObjectMgr': {},
        'dw/system/Transaction': {},
        '*/cartridge/scripts/helpers/ckoHelper': ckoHelper,
        '*/cartridge/config/constants': constants,
    });
}

/**
 * @param {Array} instruments [{ method, amount }]
 * @returns {Object} An order of EUR 45.00
 */
function makeOrder(instruments) {
    var list = (instruments || [{ method: 'CHECKOUTCOM_CARD' }]).map(function(definition) {
        return {
            getPaymentMethod: function() { return definition.method; },
            getPaymentTransaction: function() {
                return {
                    getAmount: function() {
                        return {
                            isAvailable: function() { return definition.amount !== undefined; },
                            getValue: function() { return definition.amount; },
                        };
                    },
                };
            },
        };
    });

    return {
        getOrderNo: function() { return '00001'; },
        getCurrencyCode: function() { return 'EUR'; },
        getPaymentInstruments: function() { return { toArray: function() { return list; } }; },
    };
}

/**
 * @param {Object} [overrides] Payment fields
 * @returns {Object} A captured payment of EUR 45.00 for order 00001
 */
function paid(overrides) {
    return Object.assign({ id: 'pay_1', reference: '00001', approved: true, status: 'Captured', amount: 4500, currency: 'EUR' }, overrides);
}

describe('Site binding: orderGuard', function() {
    var calls;
    var ckoHelper;
    var orderGuard;

    beforeEach(function() {
        calls = [];
        ckoHelper = withSiteMarker({
            getValue: function() { return 'sandbox'; },
            getAmount: function() { return '4500'; },
            getFormattedPrice: function(value) { return String(Math.round(Number(value) * 100)); },
            redactServiceLog: function(value) { return JSON.stringify(value); },
            gatewayClientRequest: function(serviceId, data) {
                calls.push({ serviceId: serviceId, data: data });

                if (data.query) {
                    return { data: [paid({ id: 'pay_here', metadata: { site_id: 'SiteA' } }), paid({ id: 'pay_there', metadata: { site_id: 'SiteB' } }), paid({ id: 'pay_old' })] };
                }

                if (data.paymentToken) {
                    return paid({ id: data.paymentToken, metadata: { site_id: data.paymentToken === 'pay_there' ? 'SiteB' : 'SiteA' } });
                }

                return { action_id: 'act_1' };
            },
        });
        orderGuard = loadOrderGuard(ckoHelper);
    });

    it('a payment of another site never pays an order with the same number', function() {
        var order = makeOrder();

        assert.isFalse(orderGuard.isPaymentFor(order, paid({ metadata: { site_id: 'SiteB' } })));
        assert.isTrue(orderGuard.isPaymentFor(order, paid({ metadata: { site_id: 'SiteA' } })));
    });

    it('a payment without the marker (created before it) pays as before', function() {
        assert.isTrue(orderGuard.isPaymentFor(makeOrder(), paid()));
        assert.isTrue(orderGuard.isPaymentFor(makeOrder(), paid({ metadata: { payment_processor: 'CHECKOUTCOM_CARD' } })));
    });

    it('the payments found by reference leave out another site\'s', function() {
        var found = orderGuard.findPayments('00001');

        assert.deepEqual(found.payments.map(function(p) { return p.id; }), ['pay_here', 'pay_old']);
    });

    it('a payment of another site is never read back as this order\'s', function() {
        assert.isNull(orderGuard.readPayment('pay_there'));
        assert.equal(orderGuard.readPayment('pay_here').id, 'pay_here');
    });

    it('a payment of another site is never voided or refunded', function() {
        assert.isFalse(orderGuard.reversePayment(paid({ id: 'pay_there', metadata: { site_id: 'SiteB' } }), '00001'));
        assert.equal(calls.length, 0);
        assert.isTrue(orderGuard.reversePayment(paid({ id: 'pay_old' }), '00001'));
    });

    it('an instrument amount written by a webhook is never an amount the order accepts', function() {
        // A webhook recorded a EUR 10.00 payment on the EUR 45.00 order
        var order = makeOrder([{ method: 'CHECKOUTCOM_CARD', amount: 45 }, { method: 'CHECKOUTCOM_CARD', amount: 10 }]);

        assert.isFalse(orderGuard.isPaidAmount(order, paid({ amount: 1000 })));
        assert.isTrue(orderGuard.isPaidAmount(order, paid()));
    });

    it('the order total less its gift certificates is accepted', function() {
        var order = makeOrder([{ method: 'GIFT_CERTIFICATE', amount: 25 }, { method: 'CHECKOUTCOM_CARD', amount: 20 }]);

        assert.isTrue(orderGuard.isPaidAmount(order, paid({ amount: 2000 })));
        assert.isFalse(orderGuard.isPaidAmount(order, paid({ amount: 1000 })));
    });
});

describe('Site binding: ckoHelper', function() {
    var ckoHelper = proxyquire(CARTRIDGE + '/scripts/helpers/ckoHelper', {
        'dw/system/Transaction': {},
        'dw/order/OrderMgr': {},
        'dw/order/BasketMgr': {},
        'dw/system/Logger': log,
        'dw/object/SystemObjectMgr': {},
        'dw/web/Resource': { msg: function(key) { return key; } },
        'dw/system/Site': { getCurrent: function() { return { getID: function() { return 'SiteA'; }, getCustomPreferenceValue: function() { return null; } }; } },
        'dw/util/Locale': {},
        '*/cartridge/config/ckoCurrencyConfig': require(CARTRIDGE + '/config/ckoCurrencyConfig'),
        '*/cartridge/config/constants': constants,
        '*/cartridge/scripts/helpers/sensitiveDataHelper.js': {},
    });

    it('marks every payment with the site that creates it', function() {
        var metadata = ckoHelper.getMetadata({}, 'CHECKOUTCOM_CARD');

        assert.equal(metadata.site_id, 'SiteA');
        assert.equal(metadata.payment_processor, 'CHECKOUTCOM_CARD');
    });

    it('tells this site\'s payments, unmarked ones and other sites\' apart', function() {
        assert.isTrue(ckoHelper.isOwnSitePayment({ metadata: { site_id: 'SiteA' } }));
        assert.isTrue(ckoHelper.isOwnSitePayment({ metadata: {} }));
        assert.isTrue(ckoHelper.isOwnSitePayment({}));
        assert.isFalse(ckoHelper.isOwnSitePayment({ metadata: { site_id: 'SiteB' } }));
        assert.isTrue(ckoHelper.isMarkedForSite({ metadata: { site_id: 'SiteA' } }));
        assert.isFalse(ckoHelper.isMarkedForSite({}));
    });
});

describe('Site binding: CKOMain return and webhook', function() {
    var routes;
    var order;
    var payment;
    var recorded;
    var orderGuard;
    var eventsHelper;
    var paymentHelper;

    beforeEach(function() {
        routes = {};
        recorded = [];
        order = {
            getOrderNo: function() { return '00001'; },
            getCustomer: function() { return { getID: function() { return 'shopper'; } }; },
            getPaymentInstruments: function() { return []; },
            getPaymentStatus: function() { return { getValue: function() { return 0; } }; },
            setPaymentStatus: function() {},
            setConfirmationStatus: function() {},
        };
        payment = paid({ status: 'Authorized' });
        orderGuard = {
            findPayments: function() { return { ok: true, payments: [payment] }; },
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
            recordedPaymentIds: function() { return recorded; },
            confirmationStatusFor: function() { return 2; },
            isWebhookApplied: function() { return false; },
            markWebhookApplied: sinon.spy(),
        };
        eventsHelper = {
            paymentApproved: sinon.spy(),
            settleAwaitingOrder: sinon.spy(),
            getFundingPaymentIds: function() { return []; },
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
            '*/cartridge/scripts/helpers/eventsHelper': eventsHelper,
            '*/cartridge/scripts/middleware/csrf': {},
            '*/cartridge/scripts/helpers/ckoHelper': withSiteMarker({
                getValue: function() { return 'sandbox'; },
                gatewayClientRequest: function() { return payment; },
                redirectPaymentSuccess: function() { return true; },
                isValidResponse: function() { return true; },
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
     * @returns {Object} The shopper's return request
     */
    function request() {
        return { querystring: { 'cko-session-id': 'sid_y3oqhf46pyzuxjbcn2giaqnb44', ref: '00001', rt: 'rt-00001' }, currentCustomer: { raw: { ID: 'shopper' } } };
    }

    it('another site\'s paid payment never places this site\'s order with the same number', function() {
        payment = paid({ metadata: { site_id: 'SiteB' } });
        routes.HandleReturn(request(), {}, function() {});

        assert.isFalse(orderGuard.placeOrder.called);
        assert.isFalse(orderGuard.reversePayment.called);
        assert.isTrue(paymentHelper.getFailurePageRedirect.calledOnce);
    });

    it('this site\'s payment places its order', function() {
        payment = paid({ metadata: { site_id: 'SiteA' } });
        recorded = ['pay_other'];
        routes.HandleReturn(request(), {}, function() {});

        assert.isTrue(orderGuard.placeOrder.calledOnce);
    });

    it('an unmarked payment places an order only when it is the payment the order recorded', function() {
        recorded = ['pay_recorded'];
        routes.HandleReturn(request(), {}, function() {});
        assert.isFalse(orderGuard.placeOrder.called);

        recorded = ['pay_1'];
        routes.HandleReturn(request(), {}, function() {});
        assert.isTrue(orderGuard.placeOrder.calledOnce);

        recorded = [];
        routes.HandleReturn(request(), {}, function() {});
        assert.isTrue(orderGuard.placeOrder.calledTwice);
    });

    it('a webhook of another site is acknowledged and never applied', function() {
        var res = { json: sinon.spy(), setStatusCode: sinon.spy() };
        var body = { id: 'evt_1', type: 'payment_approved', data: { id: 'pay_there', reference: '00001', metadata: { site_id: 'SiteB' } } };

        routes.HandleWebhook({ body: JSON.stringify(body) }, res, function() {});

        assert.isFalse(eventsHelper.paymentApproved.called);
        assert.isFalse(eventsHelper.settleAwaitingOrder.called);
        assert.isFalse(res.setStatusCode.called);
    });

    it('a webhook without the marker (a payment created before it) is applied as before', function() {
        var res = { json: sinon.spy(), setStatusCode: sinon.spy() };
        var body = { id: 'evt_2', type: 'payment_approved', data: { id: 'pay_old', reference: '00001', metadata: { payment_processor: 'CHECKOUTCOM_CARD' } } };

        routes.HandleWebhook({ body: JSON.stringify(body) }, res, function() {});

        assert.isTrue(eventsHelper.paymentApproved.calledOnce);
        assert.isTrue(eventsHelper.settleAwaitingOrder.calledOnce);
    });
});
