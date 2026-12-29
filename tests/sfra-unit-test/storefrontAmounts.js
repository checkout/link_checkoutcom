'use strict';

/**
 * Storefront amount formats (ckoHelper.getFormattedPrice / getAmount): every
 * shopper payment is built from them, so they must follow Checkout.com's
 * format and give the same result as the Business Manager copy.
 */

var assert = require('chai').assert;
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();

var CARTRIDGE = '../../Cartridges/int_checkoutcom_sfra/cartridge';
var storefrontConfig = require(CARTRIDGE + '/config/ckoCurrencyConfig');
var bmConfig = require('../../Cartridges/bm_checkoutcom/cartridge/config/ckoCurrencyConfig');

/**
 * @returns {Object} ckoHelper with dw fakes
 */
function loadHelper() {
    return proxyquire(CARTRIDGE + '/scripts/helpers/ckoHelper', {
        'dw/system/Transaction': {},
        'dw/order/OrderMgr': {},
        'dw/order/BasketMgr': {},
        'dw/system/Logger': { getLogger: function() { return {}; } },
        'dw/object/SystemObjectMgr': {},
        'dw/web/Resource': { msg: function(key) { return key; } },
        'dw/system/Site': { getCurrent: function() { return {}; } },
        'dw/util/Locale': {},
        '*/cartridge/config/ckoCurrencyConfig': storefrontConfig,
        '*/cartridge/config/constants': require(CARTRIDGE + '/config/constants'),
        '*/cartridge/scripts/helpers/sensitiveDataHelper.js': {},
    });
}

/**
 * @param {string} list A space separated currency list
 * @returns {Array<string>} The sorted codes
 */
function codes(list) {
    return list.split(' ').sort();
}

describe('Storefront amount formats (ckoHelper.getFormattedPrice)', function() {
    var helper = loadHelper();

    it('multiplies most currencies by 100, CLP and CLF included', function() {
        assert.equal(helper.getFormattedPrice('45.50', 'GBP'), '4550');
        assert.equal(helper.getFormattedPrice('1050', 'CLP'), '105000');
        assert.equal(helper.getFormattedPrice('10', 'CLF'), '1000');
    });

    it('sends full-value currencies as they are, UGX included', function() {
        assert.equal(helper.getFormattedPrice('1200', 'JPY'), '1200');
        assert.equal(helper.getFormattedPrice('5000', 'UGX'), '5000');
    });

    it('multiplies three-decimal currencies by 1000, IQD included', function() {
        assert.equal(helper.getFormattedPrice('2.5', 'IQD'), '2500');
        assert.equal(helper.getFormattedPrice('2.5', 'KWD'), '2500');
    });

    it('formats the order total the same way (getAmount)', function() {
        var order = {
            totalGrossPrice: { value: 2.5 },
            getCurrencyCode: function() { return 'IQD'; },
        };

        assert.equal(helper.getAmount(order), '2500');
    });

    it('a Tabby context is for the same amount as its order, or it would be refused (KWD)', function() {
        var tabbyHelper = proxyquire(CARTRIDGE + '/scripts/helpers/tabbyHelper', {
            'dw/system/Logger': { getLogger: function() { return {}; } },
            'dw/system/Site': { getCurrent: function() { return { getCustomPreferenceValue: function() { return null; } }; } },
            '*/cartridge/scripts/helpers/ckoHelper': Object.assign({}, helper, {
                getLanguage: function() { return 'en-KW'; },
                getContextReturnUrl: function() { return ''; },
            }),
            '*/cartridge/config/constants': {},
        });

        [[2.516, 'KWD'], [12.345, 'BHD'], [45.5, 'SAR']].forEach(function(total) {
            var context = tabbyHelper.buildContextRequest({
                getDefaultShipment: function() { return null; },
                getBillingAddress: function() { return null; },
                getCustomerEmail: function() { return ''; },
                getCurrencyCode: function() { return total[1]; },
                getTotalGrossPrice: function() { return { getValue: function() { return total[0]; } }; },
            });

            assert.equal(context.amount, Number(helper.getAmount({ totalGrossPrice: { value: total[0] }, getCurrencyCode: function() { return total[1]; } })), total.join(' '));
        });
    });

    it('Tabby items are priced after whole-order discounts', function() {
        var sent = null;
        var value = function(amount) { return { getValue: function() { return amount; } }; };
        var tabbyHelper = proxyquire(CARTRIDGE + '/scripts/helpers/tabbyHelper', {
            'dw/system/Logger': { getLogger: function() { return { error: function() {} }; } },
            'dw/system/Site': { getCurrent: function() { return { getCustomPreferenceValue: function() { return null; } }; } },
            '*/cartridge/scripts/helpers/ckoHelper': Object.assign({}, helper, {
                getMetadata: function() { return {}; },
                getValue: function() { return 'sandbox'; },
                log: function() {},
                _: function() { return ''; },
                gatewayClientRequest: function(service, data) { sent = data; return null; },
            }),
            '*/cartridge/config/constants': {},
        });

        // Two at 50.00, 10% off the order
        tabbyHelper.handleRequest('CHECKOUTCOM_TABBY', {
            orderNo: '00001',
            getCurrencyCode: function() { return 'SAR'; },
            getDefaultShipment: function() { return null; },
            getProductLineItems: function() {
                return [{
                    getQuantityValue: function() { return 2; },
                    getAdjustedPrice: function() { return value(100); },
                    getProratedPrice: function() { return value(90); },
                    getProductName: function() { return 'Shirt'; },
                    getProductID: function() { return 'P1'; },
                }];
            },
        }, 'pct_1', 'Installment');

        assert.equal(sent.items[0].unit_price, 4500);
    });

    it('PlaceOrder gives Klarna in the browser the order amount in minor units', function() {
        var routes = {};
        var body = null;
        var address = { countryCode: { value: 'DE' } };
        var order = {
            orderNo: '00001',
            defaultShipment: { shippingAddress: address },
            billingAddress: address,
            customerEmail: 'shopper@example.com',
            totalGrossPrice: { value: 19.99 },
            getCurrencyCode: function() { return 'EUR'; },
        };
        var basket = {
            defaultShipment: { shippingAddress: address },
            billingAddress: address,
            totalGrossPrice: { value: 19.99, available: true },
            shipments: [],
            paymentInstruments: [{}],
            getPaymentInstruments: function() { return { toArray: function() { return []; }, size: function() { return 0; }, length: 0 }; },
        };
        var route = function(name) { routes[name] = arguments[arguments.length - 1]; };
        var server = { extend: function() {}, append: route, prepend: route, replace: route, get: route, post: route, middleware: {}, exports: function() { return routes; } };

        var originalSession = global.session;

        global.session = { privacy: {}, custom: {} };
        module.constructor.prototype.superModule = {};
        try {
            proxyquire(CARTRIDGE + '/controllers/CheckoutServices', {
                server: server,
                'dw/order/BasketMgr': { getCurrentBasket: function() { return basket; } },
                'dw/order/OrderMgr': { getOrder: function() { return order; } },
                'dw/web/Resource': { msg: function(key) { return key; } },
                'dw/system/Transaction': { wrap: function(fn) { return fn(); } },
                'dw/system/Logger': { getLogger: function() { return { error: function(message) { throw new Error(message); }, warn: function() {}, info: function() {} }; } },
                'dw/web/URLUtils': { url: function() { return ''; } },
                '*/cartridge/scripts/middleware/csrf': {},
                '*/cartridge/scripts/helpers/basketCalculationHelpers': { calculateTotals: function() {} },
                '*/cartridge/scripts/helpers/hooks': function() { return { error: false, status: 'success' }; },
                '*/cartridge/scripts/hooks/validateOrder': {},
                '*/cartridge/scripts/checkout/checkoutHelpers': {
                    validatePayment: function() { return { error: false }; },
                    calculatePaymentTransaction: function() { return { error: false }; },
                    createOrder: function() { return order; },
                    handlePayments: function() { return { action: true }; },
                },
                '*/cartridge/scripts/helpers/basketValidationHelpers': { validateProducts: function() { return { error: false }; } },
                '*/cartridge/scripts/helpers/addressHelpers': {},
                '*/cartridge/scripts/helpers/orderGuard': { screenOrder: function() { return { status: 'success' }; } },
                '*/cartridge/scripts/helpers/ckoHelper': helper,
            });
        } finally {
            delete module.constructor.prototype.superModule;
        }

        routes.PlaceOrder.call({ emit: function() {} }, {
            session: { privacyCache: { get: function() { return null; }, set: function() {} } },
            currentCustomer: {},
            form: {},
            locale: { id: 'de_DE' },
        }, { json: function(data) { body = data; } }, function() {});
        global.session = originalSession;

        assert.isTrue(body.action, JSON.stringify(body));
        assert.strictEqual(body.order.purchaseAmount, 1999);
    });

    it('matches whole currency codes only', function() {
        assert.equal(helper.getCkoFormatedValue('JP'), 100);
        assert.equal(helper.getCkoFormatedValue('BHD KWD'), 100);
        assert.equal(helper.getCkoFormatedValue('jpy'), 1);
    });

    it('uses the same table as Business Manager', function() {
        assert.deepEqual(codes(storefrontConfig.x1.currencies), codes(bmConfig.x1.currencies));
        assert.deepEqual(codes(storefrontConfig.x1000.currencies), codes(bmConfig.x1000.currencies));
        assert.equal(Number(storefrontConfig.x1.multiple), Number(bmConfig.x1.multiple));
        assert.equal(Number(storefrontConfig.x1000.multiple), Number(bmConfig.x1000.multiple));
    });
});
