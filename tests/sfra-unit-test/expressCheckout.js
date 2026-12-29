'use strict';

/**
 * Express checkout from the product page or cart: the basket has no shipping
 * address until the wallet's is copied to it, and SFRA's order validation refuses
 * a basket without one. It must run after the address is set, and still run.
 */

var assert = require('chai').assert;
var sinon = require('sinon');
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();

var CARTRIDGE = '../../Cartridges/int_checkoutcom_sfra/cartridge';
var constants = require(CARTRIDGE + '/config/constants');

describe('PayPal-ExpressCheckout from the product page', function() {
    var originals;

    beforeEach(function() {
        originals = { session: global.session, empty: global.empty };
        global.session = { privacy: { ckoPayPalContextId: 'pct_1' } };
        global.empty = function(value) { return !value; };
    });

    afterEach(function() {
        global.session = originals.session;
        global.empty = originals.empty;
    });

    /**
     * Run the route with the real expressCheckoutHelper.
     * @param {string} street The street PayPal answers
     * @param {Object} [options] context (what Checkout.com answers), profile (logged in shopper)
     * @returns {Object} The JSON response, the basket's shipment and the spies
     */
    function run(street, options) {
        var logged = [];
        var routes = {};
        var body = null;
        var shipment = { shippingAddress: null, shippingMethodID: 'express' };
        var basket = { defaultShipment: shipment };
        var order = { orderNo: '1', orderToken: 't', getCustomerEmail: function() { return ''; } };
        var setPaymentData = sinon.stub().returns(order);
        var copy = sinon.spy(function(data) { shipment.shippingAddress = data.address; });
        var COHelpers = {
            copyShippingAddressToShipment: copy,
            recalculateBasket: function() {},
            handlePayments: function() { return {}; },
        };
        var route = function(name) { routes[name] = arguments[arguments.length - 1]; };
        var site = { getCurrent: function() { return { getCustomPreferenceValue: function() { return true; } }; } };
        var helper = proxyquire(CARTRIDGE + '/scripts/helpers/expressCheckoutHelper', {
            'dw/system/Site': site,
            'dw/system/Logger': { getLogger: function() { return { error: function() {} }; } },
            '*/cartridge/scripts/checkout/checkoutHelpers': COHelpers,
            '*/cartridge/scripts/helpers/basketValidationHelpers': { validateProducts: function() { return { error: false }; } },
            '*/cartridge/scripts/helpers/hooks': function(point, name, argument, fallback) { return fallback(argument); },
            // As SFRA: ensureValidShipments
            '*/cartridge/scripts/hooks/validateOrder': { validateOrder: function(b) { return { error: !(b.defaultShipment.shippingAddress && b.defaultShipment.shippingAddress.address1) }; } },
        });

        proxyquire(CARTRIDGE + '/controllers/PayPal', {
            server: { get: route, post: route, middleware: { https: function() {} }, exports: function() { return {}; } },
            'dw/order/BasketMgr': { getCurrentBasket: function() { return basket; } },
            'dw/order/TaxMgr': {},
            'dw/system/Logger': { getLogger: function() { return { error: function() { logged.push(Array.prototype.join.call(arguments, ' ')); } }; } },
            'dw/system/Site': site,
            'dw/web/Resource': { msg: function(key) { return key; } },
            'dw/web/URLUtils': { url: function() { return '/confirm'; } },
            '*/cartridge/scripts/helpers/ckoHelper': {
                getValue: function() { return 'sandbox'; },
                restoreBasket: function() {},
                createContext: function() {
                    return { status: 'OK', object: (options && options.context) || { payment_request: { customer: { email: 'a@example.com', name: 'A B' }, shipping: { address: { address_line1: street, city: 'London', zip: 'N1', country: 'GB' } } } } };
                },
            },
            '*/cartridge/scripts/helpers/orderGuard': { screenOrder: function() { return { status: 'success' }; }, placeOrder: function() { return { error: false }; } },
            '*/cartridge/scripts/middleware/csrf': {},
            '*/cartridge/config/constants': constants,
            '*/cartridge/scripts/helpers/payPalHelper': { setPaymentData: setPaymentData },
            '*/cartridge/scripts/helpers/expressCheckoutHelper': helper,
            '*/cartridge/scripts/checkout/checkoutHelpers': COHelpers,
        });
        routes.ExpressCheckout({ currentCustomer: { profile: options && options.profile }, form: { paymentContextId: 'pct_1' }, session: { privacyCache: { get: function() { return null; } } }, locale: { id: 'en_GB' } }, { json: function(data) { body = data; } }, function() {});

        return { logged: logged.join(), body: body, copy: copy, setPaymentData: setPaymentData };
    }

    it('places the order of a basket that had no shipping address, keeping its shipping method', function() {
        var result = run('1 High St');

        assert.isFalse(result.body.error);
        assert.equal(result.body.continueUrl, '/confirm');
        assert.equal(result.copy.firstCall.args[0].shippingMethod, 'express');
    });

    it('still refuses a basket whose address is not valid, before creating the order', function() {
        var result = run('');

        assert.isTrue(result.body.error);
        assert.isFalse(result.setPaymentData.called);
    });

    describe('without a customer in the payment context', function() {
        var context = function() {
            return { payment_request: { shipping: { first_name: 'Ann', last_name: 'Lee Park', address: { address_line1: '1 High St', city: 'London', zip: 'N1', country: 'GB' } } } };
        };

        it('uses the shipping name, and the email of the logged in shopper', function() {
            var result = run('', { context: context(), profile: { email: 'ann@example.com' } });

            assert.isFalse(result.body.error);
            assert.equal(result.setPaymentData.firstCall.args[3], 'ann@example.com');
            assert.equal(result.copy.firstCall.args[0].address.lastName, 'Lee Park');
        });

        it('refuses a guest with no email anywhere, and logs the field names but no personal data', function() {
            var result = run('', { context: context() });

            assert.isTrue(result.body.error);
            assert.isFalse(result.setPaymentData.called);
            assert.include(result.logged, '"address_line1":"string"');
            assert.notInclude(result.logged, 'High St');
        });
    });
});

describe('Google Pay on the product page', function() {
    var originals;

    beforeEach(function() {
        originals = { $: global.$, jQuery: global.jQuery, document: global.document, google: global.google };
    });

    afterEach(function() {
        Object.keys(originals).forEach(function(key) { global[key] = originals[key]; });
    });

    /**
     * Click the button.
     * @param {Object} basketAnswer What CKOMain-CreateBasketForPDP answers
     * @param {Object} [orderAnswer] What GooglePay-ExpressCheckout answers
     * @returns {Object} The requests, whether the error was shown and the payment window opened
     */
    function click(basketAnswer, orderAnswer) {
        var file = require.resolve(CARTRIDGE + '/static/default/js/pdpExpressGooglePay.js');
        var ready;
        var handler;
        var result = { requests: [], errorShown: false, opened: false };
        var pending = { then: function() { return this; }, catch: function() { return this; } };

        global.$ = function(selector) {
            return {
                val: function() { return selector; },
                first: function() { return this; },
                click: function(fn) { handler = fn; },
                show: function() { result.errorShown = true; },
                ready: function() {},
            };
        };
        global.$.ajax = function(options) {
            result.requests.push(options);
            if (options.url === 'ckoCreateBasketForPDP') {
                options.success(basketAnswer);
            } else if (options.url === 'ckoGooglePayExpressCheckout') {
                options.success(orderAnswer);
            }
        };
        global.jQuery = global.$;
        global.document = {
            getElementById: function(id) { return { value: id }; },
            addEventListener: function(name, fn) { ready = fn; },
        };
        global.google = { payments: { api: { PaymentsClient: function(config) {
            result.callbacks = config.paymentDataCallbacks;
            this.isReadyToPay = function() { return pending; };
            this.loadPaymentData = function() { result.opened = true; return pending; };
        } } } };
        delete require.cache[file];
        require(file);
        ready();
        handler();

        return result;
    }

    it('waits for the basket before asking for its shipping methods', function() {
        var result = click({ success: true });
        var urls = result.requests.map(function(r) { return r.url; });

        assert.deepEqual(urls.slice(1), ['ckoCreateBasketForPDP', 'ckoGetShippingMethods']);
        assert.isFalse(result.requests[1].async);
        assert.isTrue(result.opened);
    });

    it('shows an error and opens no payment window when the basket was not created', function() {
        var result = click({ success: false, error: true });

        assert.lengthOf(result.requests, 2);
        assert.isTrue(result.errorShown);
        assert.isFalse(result.opened);
    });

    it('tells Google the payment failed, with the reason, when the order is refused', function() {
        var result = click({ success: true }, { error: true, errorMessage: 'not valid' });

        return result.callbacks.onPaymentAuthorized({ paymentMethodData: { tokenizationData: { token: '{}' } } }).then(function(answer) {
            assert.equal(answer.transactionState, 'ERROR');
            assert.equal(answer.error.message, 'not valid');
        });
    });
});

describe('Express checkout: an order refused by the payment method setup', function() {
    it('logs the payment method, and creates no order', function() {
        var logged = [];
        var createOrder = sinon.spy();
        var helper = proxyquire(CARTRIDGE + '/scripts/helpers/expressCheckoutHelper', {
            'dw/system/Site': {},
            'dw/system/Logger': { getLogger: function() { return { error: function() { logged.push(Array.prototype.join.call(arguments, ' ')); } }; } },
            '*/cartridge/scripts/checkout/checkoutHelpers': {
                calculatePaymentTransaction: function() { return { error: false }; },
                validatePayment: function() { return { error: true }; },
                createOrder: createOrder,
            },
        });

        assert.isNull(helper.createOrder({}, { paymentInstruments: [{ paymentMethod: 'CHECKOUTCOM_GOOGLE_PAY' }], totalGrossPrice: { value: 10 }, currencyCode: 'GBP' }));
        assert.include(logged[0], 'CHECKOUTCOM_GOOGLE_PAY');
        assert.isFalse(createOrder.called);
    });
});

describe('Wallet payments: the processing channel', function() {
    ['googlePayHelper', 'applePayHelper'].forEach(function(name) {
        it(name + ' sends it when it is set, and only then', function() {
            ['pc_1', null].forEach(function(channel) {
                var sent = [];
                var none = function() { return {}; };
                var amount = { getValue: function() { return 10; } };
                var order = {
                    orderNo: '1',
                    totalGrossPrice: { value: 10 },
                    getCurrencyCode: function() { return 'GBP'; },
                    getBillingAddress: function() { return null; },
                    getPaymentInstruments: function() { return [{ getPaymentTransaction: function() { return { getAmount: function() { return amount; } }; } }]; },
                };
                var ckoHelper = {
                    getValue: function(key) { return key === constants.CKO_PROCESSING_CHANNEL_ID ? channel : 'sandbox'; },
                    gatewayClientRequest: function(service, data) { sent.push(data); return { token: 'tok_1', id: 'pay_1' }; },
                    paymentSuccess: function() { return true; },
                    _: function() { return ''; },
                };
                ['getHost', 'formatCustomerIP', 'log', 'getMetadata', 'isMadaCard', 'getCustomer', 'getFormattedPrice', 'getBillingDescriptor', 'getShipping', 'getGooglePay3Ds', 'getReturnUrl', 'getCaptureTime', 'updateCustomerData'].forEach(function(fn) { ckoHelper[fn] = none; });

                proxyquire(CARTRIDGE + '/scripts/helpers/' + name, {
                    'dw/order/OrderMgr': { getOrder: function() { return order; } },
                    'dw/system/Logger': { getLogger: function() { return { error: function() {} }; } },
                    '*/cartridge/scripts/helpers/ckoHelper': ckoHelper,
                    '*/cartridge/config/constants': constants,
                }).handleRequest('{}', 'X', '1');

                assert.lengthOf(sent, 2);
                assert.strictEqual(sent[1].processing_channel_id, channel || undefined);
            });
        });
    });
});
