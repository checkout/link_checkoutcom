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
