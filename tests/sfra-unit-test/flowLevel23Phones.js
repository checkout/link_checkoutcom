'use strict';

/**
 * Flow payment session (SFRA): phones as { country_code, number } and Visa /
 * Mastercard Level 2 / Level 3 data, sent only when the order has the value.
 */

var assert = require('chai').assert;
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();

var SFRA = '../../Cartridges/int_checkoutcom_sfra/cartridge';
var phoneHelper = require(SFRA + '/scripts/helpers/phoneHelper');

/**
 * @param {number} value An amount
 * @returns {Object} A dw.value.Money fake
 */
function money(value) {
    return { available: true, getValue: function() { return value; }, isAvailable: function() { return true; } };
}

/**
 * @param {Object} values phone, country
 * @returns {Object} A dw.order.OrderAddress fake
 */
function address(values) {
    return {
        getPhone: function() { return values.phone || null; },
        getCountryCode: function() { return values.country ? { getValue: function() { return values.country; } } : null; },
    };
}

/**
 * @param {Object} options taxPolicy (1 net, 0 gross)
 * @returns {Object} flowHelper with dw fakes
 */
function loadFlowHelper(options) {
    return proxyquire(SFRA + '/scripts/helpers/flowHelper', {
        'dw/system/Logger': { getLogger: function() { return { info: function() {}, warn: function() {}, error: function() {} }; } },
        'dw/value/Money': {},
        'dw/util/StringUtils': {},
        'dw/system/Transaction': {},
        'dw/web/Resource': { msg: function(key) { return key; } },
        'dw/system/Site': { getCurrent: function() { return { getDefaultLocale: function() { return 'en_US'; } }; } },
        'dw/order/TaxMgr': { TAX_POLICY_NET: 1, TAX_POLICY_GROSS: 0, getTaxationPolicy: function() { return options.taxPolicy; } },
        'dw/web/URLUtils': { https: function(route) { return { toString: function() { return 'https://shop.example/' + route; } }; } },
        '*/cartridge/scripts/helpers/ckoHelper': {
            getFormattedPrice: function(value) { return String(Math.round(Number(value) * 100)); },
            getCustomer: function() { return { email: 'jordan@example.com', name: 'Jordan Smith' }; },
            getAmount: function() { return 5300; },
            getValue: function(id) { return (options.prefs && options.prefs[id]) || null; },
            getSiteName: function() { return 'Shop'; },
            getLanguage: function() { return 'en-US'; },
            getBillingDescriptor: function() { return null; },
            getFormattedBillingAddress: function() { return { address_line1: '1 Main St', country: 'GB' }; },
            getMetadata: function() { return {}; },
            getReturnUrl: function(route) { return 'https://shop.example/' + route; },
            get3Ds: function() { return { enabled: true }; },
            getShipping: function() { return { address: { address_line1: 'Unter den Linden 1', country: 'DE' } }; },
        },
        '*/cartridge/config/constants': {},
        '*/cartridge/config/ckoFlowConfig': require(SFRA + '/config/ckoFlowConfig'),
        '*/cartridge/scripts/services/flowSessions': {},
        '*/cartridge/scripts/helpers/phoneHelper': phoneHelper,
    });
}

/**
 * @param {Object} options orderNo, tax (line tax under net), unit, billingPhone, shippingPhone
 * @returns {Object} A dw.order.Order fake: one line of 40.00, shipping 5.00, tax 8.00
 */
function makeOrder(options) {
    var line = {
        getQuantityValue: function() { return 2; },
        getPrice: function() { return money(options.price || 40); },
        getAdjustedPrice: function() { return money(40); },
        getProratedPrice: function() { return money(options.prorated || 40); },
        getProductName: function() { return options.name || 'Shirt'; },
        getProductID: function() { return options.id || 'P1'; },
        getAdjustedTax: function() { return money(8); },
        getProduct: function() { return options.unit === undefined ? null : { getUnit: function() { return options.unit; }, custom: { ckoCommodityCode: options.code } }; },
    };

    return {
        getOrderNo: function() { return options.orderNo || '00001'; },
        getCurrencyCode: function() { return 'EUR'; },
        getProductLineItems: function() {
            var items = [line];
            var index = 0;

            return { iterator: function() { return { hasNext: function() { return index < items.length; }, next: function() { return items[index++]; } }; } };
        },
        getAdjustedShippingTotalPrice: function() { return money(5); },
        getTotalTax: function() { return money(8); },
        getBillingAddress: function() { return address({ phone: options.billingPhone, country: 'GB' }); },
        getDefaultShipment: function() {
            return { getShippingAddress: function() { return address({ phone: options.shippingPhone, country: 'DE' }); } };
        },
    };
}

describe('Flow session (SFRA): phones', function() {
    it('splits the calling code from the number when it can be told', function() {
        assert.deepEqual(phoneHelper.toPhone('+49 30123456'), { country_code: '+49', number: '30123456' });
        assert.deepEqual(phoneHelper.toPhone('+4930123456'), { country_code: '+49', number: '30123456' });
        assert.deepEqual(phoneHelper.toPhone('030 123456', 'DE'), { country_code: '+49', number: '30123456' });
        assert.deepEqual(phoneHelper.toPhone('06 1 234 5678', 'HU'), { country_code: '+36', number: '12345678' });
        assert.deepEqual(phoneHelper.toPhone('06 1234 5678', 'IT'), { country_code: '+39', number: '0612345678' });
    });

    it('keeps the number as it is when the prefix rule is not known, never sending a null country code', function() {
        assert.deepEqual(phoneHelper.toPhone('0712345678', 'CI'), { number: '0712345678' });
        assert.deepEqual(phoneHelper.toPhone('030123456'), { number: '030123456' });
        assert.isNull(phoneHelper.toPhone(''));
    });

    it('sends the billing phone for billing and the customer, the shipping address\'s own for shipping', function() {
        var request = loadFlowHelper({ taxPolicy: 0 }).getSessionRequest(makeOrder({ billingPhone: '+44 7700900123', shippingPhone: '030 123456' }));

        assert.deepEqual(request.billing.phone, { country_code: '+44', number: '7700900123' });
        assert.deepEqual(request.customer.phone, { country_code: '+44', number: '7700900123' });
        assert.deepEqual(request.shipping.phone, { country_code: '+49', number: '30123456' });
    });

    it('falls back to the billing phone when the shipping address has none', function() {
        var request = loadFlowHelper({ taxPolicy: 0 }).getSessionRequest(makeOrder({ billingPhone: '+44 7700900123' }));

        assert.deepEqual(request.shipping.phone, { country_code: '+44', number: '7700900123' });
    });
});

describe('Flow session (SFRA): Level 2 / Level 3 data', function() {
    it('sends no tax or shipping totals without Level 3 data: Klarna refuses a tax the items do not carry', function() {
        [0, 1].forEach(function(taxPolicy) {
            var request = loadFlowHelper({ taxPolicy: taxPolicy }).getSessionRequest(makeOrder({ orderNo: '00000123' }));

            assert.deepEqual(request.processing, { order_id: '00000123' });
            request.items.forEach(function(item) { assert.notProperty(item, 'tax_amount'); });
        });
    });

    it('sends no processing data at all when there is none', function() {
        assert.notProperty(loadFlowHelper({ taxPolicy: 0 }).getSessionRequest(makeOrder({ orderNo: 'ORDER-0000000000001' })), 'processing');
    });

    it('leaves out an order number longer than 15 characters', function() {
        var processing = loadFlowHelper({ taxPolicy: 1, prefs: { ckoFlowLevelThreeEnabled: true } }).getLevelTwoProcessing(makeOrder({ orderNo: 'ORDER-0000000000001' }));

        assert.notProperty(processing, 'order_id');
        assert.equal(processing.tax_amount, 800);
    });

    it('net taxation: tax is an item of its own, never on the product lines too; the items add up', function() {
        var items = loadFlowHelper({ taxPolicy: 1 }).getItems(makeOrder({ unit: 'each' }));

        assert.equal(items[0].unit_of_measure, 'EACH');
        assert.equal(items.reduce(function(sum, item) { return sum + item.total_amount; }, 0), 4000 + 500 + 800);
    });

    it('gross taxation: no item tax (it is inside the price); a unit that is not a measure code is left out', function() {
        var item = loadFlowHelper({ taxPolicy: 0 }).getItems(makeOrder({ unit: 'Stück 2' }))[0];

        assert.notProperty(item, 'tax_amount');
        assert.notProperty(item, 'unit_of_measure');
    });

    it('whole-order discount: the items are what is left to pay', function() {
        // 10% off the order: 40.00 becomes 36.00
        var items = loadFlowHelper({ taxPolicy: 1 }).getItems(makeOrder({ prorated: 36 }));

        assert.equal(items[0].total_amount, 3600);
        assert.equal(items[0].unit_price, 1800);
    });

    describe('full Level 3 data', function() {
        var prefs = { ckoFlowLevelThreeEnabled: true, ckoFlowCommodityCode: 'DEFAULT' };

        it('sends what the schemes require, and the amounts reconcile', function() {
            var request = loadFlowHelper({ taxPolicy: 1, prefs: prefs }).getSessionRequest(makeOrder({
                price: 50, prorated: 36, unit: null, name: 'A shirt with a very long name', id: '701642868170M',
            }));

            assert.deepEqual(request.items, [{
                name: 'A shirt with a very long n',
                quantity: 2,
                unit_price: 2500,
                discount_amount: 1400,
                total_amount: 3600,
                tax_amount: 720,
                reference: '01642868170M',
                type: 'physical',
                unit_of_measure: 'EACH',
                commodity_code: 'DEFAULT',
            }]);
            assert.deepEqual(request.processing, { order_id: '00001', tax_amount: 800, shipping_amount: 500, duty_amount: 0 });
        });

        it('a price that does not divide by the quantity still reconciles, with no negative discount', function() {
            var item = loadFlowHelper({ taxPolicy: 1, prefs: prefs }).getItems(makeOrder({ price: 40.01, prorated: 40.01 }))[0];

            assert.equal((item.unit_price * item.quantity) - item.discount_amount, item.total_amount);
            assert.isAtLeast(item.discount_amount, 0);
        });

        it('prefers the product\'s own commodity code', function() {
            assert.equal(loadFlowHelper({ taxPolicy: 1, prefs: prefs }).getItems(makeOrder({ unit: 'EACH', code: '6205' }))[0].commodity_code, '6205');
        });

        it('keeps shipping and tax as items when prices include tax, or the session has no processing data', function() {
            var gross = loadFlowHelper({ taxPolicy: 0, prefs: prefs }).getItems(makeOrder({}));
            var cardForm = loadFlowHelper({ taxPolicy: 1, prefs: prefs }).getItems(makeOrder({}), true, true);

            assert.deepEqual(gross.map(function(i) { return i.reference; }), ['P1', 'shipping']);
            assert.deepEqual(cardForm.map(function(i) { return i.reference; }), ['P1', 'shipping', 'tax']);
        });
    });
});
